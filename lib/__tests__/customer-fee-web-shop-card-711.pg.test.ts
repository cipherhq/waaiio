/**
 * M711 on disposable PostgreSQL 17: the managed web-shop card charge carries the passed-on payment
 * fee (#1608@r5 F1-F7, S1a, S2, S2.1, S2.2, S3.1a, S3.1b, S4, S5).
 *
 * The point of these cases is the chain, not the row. public.payments is guarded at INSERT by
 * private.web_tender_payment_guard_640, which refuses an amount that is not the claimed attempt's,
 * and the same figure is compared again at bind, dispatch, context and the terminal observation. So
 * each case follows the charge through those checks rather than reading the payment alone.
 * Provider observations are fixtures; no provider is called.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const url = process.env.CUSTOMER_FEE_WEB_SHOP_CARD_711_TEST_DATABASE_URL;
if (!url) throw new Error('CUSTOMER_FEE_WEB_SHOP_CARD_711_TEST_DATABASE_URL required');
const u = new URL(url);
if (!['localhost', '127.0.0.1'].includes(u.hostname) || u.pathname !== '/waaiio_customer_fee_web_shop_card_711_test') {
  throw new Error('Dedicated local full-schema M711 test database required');
}
const migration = readFileSync('supabase/migrations/711_customer_fee_web_shop_card.sql', 'utf8');
const rollback = readFileSync('docs/ops/711-customer-fee-web-shop-card-rollback.sql', 'utf8');
const catSql = readFileSync('scripts/release-v3/catalog-v3.sql', 'utf8');

let db: Client;
const rows = async (sql: string, args: unknown[] = [], conn = db) => (await conn.query(sql, args)).rows;
const one = async (sql: string, args: unknown[] = [], conn = db) => (await rows(sql, args, conn))[0];
const val = async (sql: string, args: unknown[] = [], conn = db) => (await one(sql, args, conn)).r;
async function role<T>(name: 'anon' | 'authenticated' | 'service_role', fn: () => Promise<T>) {
  await db.query('SET ROLE ' + name);
  try { return await fn(); } finally { await db.query('RESET ROLE'); }
}
const digest = () => randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
const svc = (name: string, args: unknown[]) => val('SELECT public.svc_web_bank_' + name + '_647(' + args.map((_, i) => '$' + (i + 1)).join(',') + ') r', args);

type Shop = { business: string; owner: string; product: string; phone: string; email: string };
async function shop(opts: { tax?: boolean; price?: number } = {}): Promise<Shop> {
  const [business, owner, product] = Array.from({ length: 3 }, () => randomUUID());
  const phone = '+234801' + String(Math.floor(Math.random() * 1_000_000)).padStart(6, '0');
  const email = owner + '@example.test';
  await rows('INSERT INTO auth.users(id,email,email_confirmed_at,phone,phone_confirmed_at) VALUES($1,$2,now(),$3,now())', [owner, email, phone.slice(1)]);
  await rows("INSERT INTO businesses(id,owner_id,name,slug,address,city,phone,country_code,status,category,subscription_tier,metadata,bot_code) VALUES($1,$2,'Web shop',$1::uuid::text,'Address','City',$3,'NG','active','restaurant','growth',$4,$5)",
    [business, owner, phone, JSON.stringify({ bank_transfer_enabled: true }), 'T' + business.replace(/-/g, '').slice(0, 16).toUpperCase()]);
  await rows("INSERT INTO business_capabilities(business_id,capability,is_enabled) VALUES($1,'ordering',true) ON CONFLICT(business_id,capability) DO UPDATE SET is_enabled=true", [business]);
  await rows("INSERT INTO products(id,business_id,name,price,is_active,track_inventory,stock_quantity) VALUES($1,$2,'Meal',$3,true,true,10)", [product, business, opts.price ?? 100]);
  await rows("INSERT INTO business_bank_accounts(id,business_id,bank_name,account_number,account_name) VALUES($1,$2,'Bank A','1234567890','Merchant A')", [randomUUID(), business]);
  if (opts.tax) await rows("INSERT INTO merchant_tax_settings(business_id,enabled,label,rate_bps,price_mode) VALUES($1,true,'Tax',750,'exclusive')", [business]);
  return { business, owner, product, phone, email };
}
async function feeConfig(on: boolean): Promise<string | null> {
  const config = { fee_policy_enabled: on, pricing_tiers: { growth: { feePercentage: 2.5, feeFlat: 0 }, free: { feePercentage: 3, feeFlat: 0 } },
    category_fee_rates: { ordering: { feePercentage: 2.5 } } };
  await rows('INSERT INTO platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())', [JSON.stringify(config)]);
  return val("SELECT id r FROM platform_config_versions ORDER BY effective_from DESC,id DESC LIMIT 1");
}
type Managed = { s: Shop; order: string; rev: number; secret: string };
const enable = (on = true) => rows('UPDATE private.web_bank_admission_647 SET enabled=$1', [on]);
const body = (s: Shop, qty = 2, price = 100) => ({ total_amount: qty * price, items: [{ product_id: s.product, quantity: qty, unit_price: price }] });
async function quote(s: Shop, quantity = 2) {
  const items = [{ product_id: s.product, quantity, unit_price: 100 }];
  const q = await val("SELECT public.create_order_atomic(p_bot_session_id:=NULL,p_business_id:=$1,p_user_id:=$2,p_items:=$3,p_validate_products:=true,p_preview:=true,p_channel:='web') r", [s.business, s.owner, JSON.stringify(items)]);
  return { total_amount: q.server_total, discount_amount: q.server_discount, volume_discount_amount: q.server_volume_discount, tax_snapshot: q.tax_snapshot, items };
}
async function managed(opts: { tax?: boolean } = {}): Promise<Managed> {
  const s = await shop({ tax: opts.tax });
  const t = (await one("INSERT INTO web_checkout_tokens(business_id,phone_e164,phone_verified,name_first,name_last,email,email_verified,code_hash,email_code_hash,expires_at) VALUES($1,$2,true,'Ada','Obi',$3,true,'phone-hash','email-hash',now()+'10 minutes'::interval) RETURNING id", [s.business, s.phone, s.email])).id as string;
  const secret = digest(), payload = opts.tax ? await quote(s) : body(s);
  const p = await role('service_role', () => svc('place', [t, s.business, s.owner, JSON.stringify(payload), 'card', secret]));
  expect(p).toMatchObject({ created: true, method: 'card', revision: 1 });
  return { s, order: p.order_id, rev: p.revision, secret };
}
type Route = { locator_kind: 'none'; locator_id: null; provider_connection_id: null; payment_origin: 'platform'; payout_destination: null; byo_platform_subaccount: null; account_identity: string };
const platform = (account = 'fixture-platform'): Route => ({ locator_kind: 'none', locator_id: null, provider_connection_id: null, payment_origin: 'platform', payout_destination: null, byo_platform_subaccount: null, account_identity: account });
const m651 = (name: string, args: unknown[]) => val('SELECT public.svc_web_bank_' + name + '_651(' + args.map((_, i) => '$' + (i + 1)).join(',') + ') r', args);
const prep = (b: Managed, r: Route, line: number | null, goods: number | null, config: string | null, req = randomUUID()) =>
  m651('card_prepare', [b.s.business, b.order, b.rev, b.s.owner, b.secret, req, r.account_identity, JSON.stringify(r), null, line, goods, config]);
const dispatch = (b: Managed, id: string, r: Route) => m651('card_dispatch', [b.s.business, b.order, b.rev, id, b.s.owner, b.secret, JSON.stringify(r), null]);
const context = (b: Managed, id: string, pay: string) => m651('card_context', [b.s.business, b.order, id, pay]);
const payment = (b: Managed) => rows('SELECT * FROM payments WHERE order_id=$1', [b.order]);
const attemptRow = (id: string) => one('SELECT amount,state FROM web_order_card_attempts WHERE id=$1', [id]);
const bindingRow = (id: string) => one('SELECT amount FROM private.web_card_provider_bindings_644 WHERE attempt_id=$1', [id]);
const SALE = 200;

describe('M711 the managed web-shop card stores and charges one total (real PG17)', () => {
  let config: string | null = null;
  beforeAll(async () => {
    db = new Client({ connectionString: url }); await db.connect();
    const v = Number((await one('SHOW server_version_num')).server_version_num);
    expect(v).toBeGreaterThanOrEqual(170000); expect(v).toBeLessThan(180000);
    await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
    await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone text');
    await rows('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone_confirmed_at timestamptz');
    await rows("INSERT INTO platform_settings(key,value) VALUES('minimum_bank_transfer','{\"NG\":1,\"GH\":1}'::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");
    await enable(); config = await feeConfig(true);
  });
  afterAll(async () => { await db?.end(); });

  it('S3.6 rollback restores the pre-M711 catalog exactly, and re-applying is idempotent', async () => {
    const before = await rows(catSql);
    await db.query(rollback);
    const back = await rows(catSql);
    expect(back).not.toEqual(before);
    expect(await val("SELECT has_function_privilege('service_role','public.svc_web_bank_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text)','EXECUTE') r")).toBe(false);
    expect(await val("SELECT to_regprocedure('public.svc_web_bank_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid)') IS NOT NULL r")).toBe(true);
    await db.query(migration); expect(await rows(catSql)).toEqual(before);
    await db.query(migration); expect(await rows(catSql)).toEqual(before);
    await db.query(rollback); await db.query(migration); expect(await rows(catSql)).toEqual(before);
  });

  it('S3.1a no prepare overload survives that could write a payment without the line', async () => {
    const fs = await rows("SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) args,p.prosecdef,p.proconfig,p.oid FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE (n.nspname='private' AND p.proname LIKE 'web_bank_service_card_prepare_6%') OR (n.nspname='public' AND p.proname LIKE 'svc_web_bank_card_prepare_6%')");
    expect(fs).toHaveLength(3);
    for (const f of fs) {
      expect(f.args).toMatch(/p_customer_fee numeric, p_fee_goods numeric, p_fee_config uuid$/);
      expect(f.prosecdef).toBe(f.nspname === 'private');
      expect(f.proconfig).toEqual(['search_path=""']);
      for (const r of ['anon', 'authenticated', 'service_role']) {
        expect(await val("SELECT has_function_privilege($1,$2::oid,'EXECUTE') r", [r, f.oid])).toBe(r === 'service_role');
      }
    }
  });

  it('S3.1c the status payload carries the order total, and a line computed from it is accepted', async () => {
    const b = await managed(), r = platform(), line = 5;
    // Where the application gets the goods figure: the customer's own status payload, which reads
    // the order row under business+order+customer+digest. The application cannot read that table.
    const status = await role('service_role', () => svc('status', [b.s.business, b.order, b.s.owner, b.secret]));
    expect(Number(status.total_amount)).toBe(SALE);
    expect(status).toMatchObject({ order_id: b.order, method: 'card', state: 'open' });
    // A different customer's digest gets nothing at all, so the figure stays inside that scope.
    expect(await role('service_role', () => svc('status', [b.s.business, b.order, b.s.owner, digest()]))).toBeNull();
    // Driven from exactly that figure, prepare accepts the line and stores sale + line.
    const p = await role('service_role', () => prep(b, r, line, Number(status.total_amount), config));
    expect(Number((await payment(b))[0].amount)).toBe(SALE + line);
    expect(Number((await payment(b))[0].customer_fee_amount)).toBe(line);
    // And `public.orders` is readable by no application role, which is why this path exists.
    for (const grantee of ['service_role', 'authenticated', 'anon']) {
      expect(await val('SELECT has_table_privilege($1,$2,$3) r', [grantee, 'public.orders', 'SELECT'])).toBe(false);
    }
  });

  it('F1/S2.2 a line is stored once: the attempt, the binding and the payment all hold sale + line', async () => {
    const b = await managed(), r = platform(), line = 5;
    const p = await role('service_role', () => prep(b, r, line, SALE, config));
    expect(p).toMatchObject({ state: 'pre_dispatch' });
    const pay = (await payment(b))[0];
    expect(Number(pay.amount)).toBe(SALE + line);
    expect(Number(pay.customer_fee_amount)).toBe(line);
    expect(pay.fee_basis.customer_fee_amount).toBe(line);
    expect(pay.fee_policy_version).toBe(1);
    expect(Number((await attemptRow(p.attempt_id)).amount)).toBe(SALE + line);
    expect(Number((await bindingRow(p.attempt_id)).amount)).toBe(SALE + line);
    // The figure the provider is handed, and the one verification compares, are the stored total.
    const d = await role('service_role', () => dispatch(b, p.attempt_id, r));
    expect(Number(d.amount)).toBe(SALE + line);
    const c = await role('service_role', () => context(b, p.attempt_id, p.payment_id));
    expect(Number(c.amount)).toBe(SALE + line);
    // Waaiio's own fee still answers to the sale alone: no split figure moved (F7, G1b).
    expect(Number(d.fee_total)).toBe(Number(((SALE * 2.5) / 100).toFixed(2)));
  });

  it('S1a the terminal observation on a lined attempt matches, through the M644 delegate', async () => {
    const b = await managed(), r = platform(), line = 5;
    const p = await role('service_role', () => prep(b, r, line, SALE, config));
    const d = await role('service_role', () => dispatch(b, p.attempt_id, r));
    expect(await val('SELECT tax_allocation IS NULL r FROM payments WHERE id=$1', [p.payment_id])).toBe(true);
    expect(await role('service_role', () => svc('card_recover_reference', [b.s.business, b.order, b.rev, p.attempt_id, p.payment_id, 'paystack', r.account_identity, d.intent_reference, d.intent_reference]))).toBe(true);
    expect(await role('service_role', () => svc('card_terminal', [b.s.business, b.order, b.rev, p.attempt_id, p.payment_id, 'paystack', r.account_identity, d.intent_reference, d.intent_reference, d.amount, d.currency, randomUUID(), 'failed', new Date(), digest()]))).toBe(true);
    // The same observation at the sale would be refused: the binding holds the total (M644:791).
    const b2 = await managed(), p2 = await role('service_role', () => prep(b2, r, line, SALE, config));
    const d2 = await role('service_role', () => dispatch(b2, p2.attempt_id, r));
    expect(await role('service_role', () => svc('card_recover_reference', [b2.s.business, b2.order, b2.rev, p2.attempt_id, p2.payment_id, 'paystack', r.account_identity, d2.intent_reference, d2.intent_reference]))).toBe(true);
    expect(await role('service_role', () => svc('card_terminal', [b2.s.business, b2.order, b2.rev, p2.attempt_id, p2.payment_id, 'paystack', r.account_identity, d2.intent_reference, d2.intent_reference, SALE, d2.currency, randomUUID(), 'failed', new Date(), digest()]))).toBe(false);
  });

  it('S2.1 fail-closed: a line computed for another goods figure is refused and the sale is stored', async () => {
    const b = await managed(), r = platform();
    const p = await role('service_role', () => prep(b, r, 5, SALE - 1, config));
    expect(p).toMatchObject({ state: 'pre_dispatch' });
    const pay = (await payment(b))[0];
    expect(Number(pay.amount)).toBe(SALE);
    expect(pay.customer_fee_amount).toBeNull();
    expect(pay.fee_basis.customer_fee_amount).toBeUndefined();
    expect(Number((await attemptRow(p.attempt_id)).amount)).toBe(SALE);
    expect(Number((await role('service_role', () => dispatch(b, p.attempt_id, r))).amount)).toBe(SALE);
  });

  it('S5 fail-closed: the config version must be the one this payment pins, and v0 never carries a line', async () => {
    const b = await managed(), r = platform();
    expect((await payment(b))).toEqual([]);
    // A config version that is not the one prepare itself pins.
    const p = await role('service_role', () => prep(b, r, 5, SALE, randomUUID()));
    expect(Number((await payment(b))[0].amount)).toBe(SALE);
    expect((await payment(b))[0].customer_fee_amount).toBeNull();
    await role('service_role', () => svc('card_release', [b.s.business, b.order, b.rev, p.attempt_id, b.s.owner, b.secret, false]));
    // The legacy fee policy: no config version exists to pin, so no line can be accepted.
    const legacy = await feeConfig(false);
    expect(legacy).not.toBeNull();
    const b0 = await managed(), p0 = await role('service_role', () => prep(b0, r, 5, SALE, legacy));
    expect(p0).toMatchObject({ state: 'pre_dispatch' });
    const pay0 = (await payment(b0))[0];
    expect(pay0.fee_policy_version).toBe(0);
    expect(Number(pay0.amount)).toBe(SALE);
    expect(pay0.customer_fee_amount).toBeNull();
    config = await feeConfig(true);
  });

  it('F5 fail-closed: a line that is not a positive, two-decimal figure below the sale is refused', async () => {
    const r = platform();
    for (const line of [0, -5, SALE, SALE + 1, 5.005]) {
      const b = await managed();
      const p = await role('service_role', () => prep(b, r, line, SALE, config));
      expect(p).toMatchObject({ state: 'pre_dispatch' });
      const pay = (await payment(b))[0];
      expect(Number(pay.amount)).toBe(SALE);
      expect(pay.customer_fee_amount).toBeNull();
      expect(Number((await attemptRow(p.attempt_id)).amount)).toBe(SALE);
    }
  });

  it('F3 a taxable order keeps exactly today figures and carries no line', async () => {
    const b = await managed({ tax: true }), r = platform();
    const p = await role('service_role', () => prep(b, r, 5, null, config));
    expect(p).toMatchObject({ state: 'pre_dispatch' });
    const pay = (await payment(b))[0];
    expect(pay.customer_fee_amount).toBeNull();
    expect(pay.tax_allocation).not.toBeNull();
    expect(Number(pay.amount)).toBe(Number((await attemptRow(p.attempt_id)).amount));
    expect(Number(pay.amount)).toBe(Number((await bindingRow(p.attempt_id)).amount));
  });

  it('F6 a replayed prepare returns the first attempt and writes no second figure', async () => {
    const b = await managed(), r = platform(), req = randomUUID(), line = 5;
    const first = await role('service_role', () => prep(b, r, line, SALE, config, req));
    const again = await role('service_role', () => prep(b, r, line, SALE, config, req));
    expect(again).toMatchObject({ attempt_id: first.attempt_id, payment_id: first.payment_id, replay: true });
    expect(await payment(b)).toHaveLength(1);
    expect(Number((await payment(b))[0].amount)).toBe(SALE + line);
    expect(Number((await attemptRow(first.attempt_id)).amount)).toBe(SALE + line);
  });

  it('S4 the M709 guard still holds the figure once it is set', async () => {
    const b = await managed(), r = platform(), line = 5;
    const p = await role('service_role', () => prep(b, r, line, SALE, config));
    await expect(rows('UPDATE payments SET customer_fee_amount=$2 WHERE id=$1', [p.payment_id, 6])).rejects.toThrow();
    await expect(rows('UPDATE payments SET amount=$2 WHERE id=$1', [p.payment_id, SALE])).rejects.toThrow();
    expect(Number((await payment(b))[0].customer_fee_amount)).toBe(line);
  });
});
