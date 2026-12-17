/** M636 web checkout SQL authority on a full migration-replayed PostgreSQL 17.
 * Real create_order_atomic, real locks, no stubs. Requires WEB_CHECKOUT_TEST_DATABASE_URL
 * (a dedicated local database, created from the catalog-oracle replay).
 */
import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';

const url = process.env.WEB_CHECKOUT_TEST_DATABASE_URL;
if (!url) throw new Error('WEB_CHECKOUT_TEST_DATABASE_URL is required for the M636 web checkout tests');
{
  const u = new URL(url);
  if (!['127.0.0.1', 'localhost'].includes(u.hostname) || u.pathname !== '/waaiio_web_checkout_test') {
    throw new Error('Dedicated local database waaiio_web_checkout_test required');
  }
}

let db: Client;
const q = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows;
const one = async (sql: string, args: unknown[] = []) => (await q(sql, args))[0];

interface Shop { business: string; owner: string; product: string }

async function shop(stock = 10, price = 100): Promise<Shop> {
  const owner = randomUUID(), business = randomUUID(), product = randomUUID();
  await q('INSERT INTO auth.users(id,email) VALUES($1,$2)', [owner, owner + '@example.test']);
  await q(`INSERT INTO businesses(id,owner_id,name,slug,address,city,phone,country_code,status,category)
           VALUES($1,$2,'Web shop',($1::uuid)::text,'Addr','City','15550000001','NG','active','restaurant')`, [business, owner]);
  await q(`INSERT INTO products(id,business_id,name,price,is_active,track_inventory,stock_quantity)
           VALUES($1,$2,'Jollof',$3,true,true,$4)`, [product, business, price, stock]);
  return { business, owner, product };
}

async function token(s: Shop, opts: { phone?: string; verified?: boolean; email?: string; emailVerified?: boolean; expires?: string } = {}) {
  const row = await one(`INSERT INTO web_checkout_tokens(business_id,phone_e164,phone_verified,name_first,name_last,email,email_verified,code_hash,expires_at)
    VALUES($1,$2,$3,'Ada','Obi',$4,$5,'hash-ok',now() + ($6)::interval) RETURNING id`,
    [s.business, opts.phone ?? '+2348011111111', opts.verified ?? true, opts.email ?? null, opts.emailVerified ?? false, opts.expires ?? '10 minutes']);
  return row.id as string;
}

function order(s: Shop, qty = 2, price = 100) {
  return { total_amount: qty * price, items: [{ product_id: s.product, quantity: qty, unit_price: price }] };
}

async function place(conn: Client, tokenId: string, s: Shop, body = order(s)) {
  const res = await conn.query('SELECT public.svc_web_checkout_place_order($1,$2,$3,$4) r', [tokenId, s.business, s.owner, JSON.stringify(body)]);
  return res.rows[0].r;
}

async function asServiceRole<T>(fn: () => Promise<T>): Promise<T> {
  await q('SET ROLE service_role');
  try { return await fn(); } finally { await q('RESET ROLE'); }
}

describe('M636 web checkout (real PostgreSQL 17)', () => {
  beforeAll(async () => {
    db = new Client({ connectionString: url });
    await db.connect();
    expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeGreaterThanOrEqual(170000);
    expect((await one("SELECT to_regprocedure('public.create_order_atomic(uuid,uuid,uuid,text,text,text,numeric,numeric,numeric,uuid,text,text,uuid,text,numeric,numeric,text,text,text,text,jsonb,uuid,boolean,numeric,jsonb,boolean)') IS NOT NULL ok")).ok).toBe(true);
    // The oracle replay omits Supabase's historical implicit API grants; restore only
    // the existing-table reads this test's assertions use as service_role.
    await q('GRANT SELECT ON public.orders, public.products, public.customer_profiles TO service_role');
  });
  afterAll(async () => { await db?.end(); });

  it('browser roles cannot reach the tables or functions', async () => {
    for (const role of ['anon', 'authenticated']) {
      const acl = await one(`SELECT
        has_table_privilege($1,'public.web_checkout_tokens','SELECT') t1,
        has_table_privilege($1,'public.web_checkout_tokens','TRUNCATE') t2,
        has_table_privilege($1,'public.web_order_events','INSERT') t3,
        has_function_privilege($1,'public.svc_web_checkout_verify(uuid,text,text)','EXECUTE') f1,
        has_function_privilege($1,'public.svc_web_checkout_verify_email(uuid,text)','EXECUTE') f2,
        has_function_privilege($1,'public.svc_web_checkout_place_order(uuid,uuid,uuid,jsonb)','EXECUTE') f3,
        has_function_privilege($1,'private.web_checkout_place_order(uuid,uuid,uuid,jsonb)','EXECUTE') f4,
        has_function_privilege($1,'public.svc_web_checkout_issue_token(uuid,text,text,text,text,text,text,timestamptz)','EXECUTE') f5`, [role]);
      expect(acl).toEqual({ t1: false, t2: false, t3: false, f1: false, f2: false, f3: false, f4: false, f5: false });
    }
    const svc = await one(`SELECT has_function_privilege('service_role','public.svc_web_checkout_place_order(uuid,uuid,uuid,jsonb)','EXECUTE') ok,
      has_table_privilege('service_role','public.web_checkout_tokens','UPDATE') upd,
      has_table_privilege('service_role','public.web_checkout_tokens','DELETE') del`);
    expect(svc).toEqual({ ok: true, upd: false, del: false });
    const defs = await q(`SELECT p.proname, p.prosecdef, p.proconfig FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='private' AND p.proname LIKE 'web_checkout_%'`);
    expect(defs).toHaveLength(4);
    for (const d of defs) { expect(d.prosecdef).toBe(true); expect(d.proconfig).toContain('search_path=""'); }
  });

  it('code check: wrong phone hides the token, 5 wrong codes kill it, a right code extends to 15 minutes', async () => {
    const s = await shop();
    const t = await token(s, { verified: false });
    const verify = (phone: string, hash: string) => asServiceRole(async () => (await one('SELECT public.svc_web_checkout_verify($1,$2,$3) r', [t, phone, hash])).r);

    expect(await verify('+2348099999999', 'hash-ok')).toEqual({ error: 'token_not_found' });
    for (let i = 1; i <= 4; i++) expect(await verify('+2348011111111', 'bad')).toEqual({ verified: false, attempts_remaining: 5 - i });
    expect(await verify('+2348011111111', 'bad')).toEqual({ error: 'max_attempts', attempts_remaining: 0 });
    expect(await verify('+2348011111111', 'hash-ok')).toEqual({ error: 'max_attempts', attempts_remaining: 0 });

    const t2 = await token(s, { verified: false });
    const ok = await asServiceRole(async () => (await one('SELECT public.svc_web_checkout_verify($1,$2,$3) r', [t2, '+2348011111111', 'hash-ok'])).r);
    expect(ok).toEqual({ verified: true, token_id: t2 });
    const exp = await one("SELECT phone_verified, expires_at > now() + interval '14 minutes' AS long FROM web_checkout_tokens WHERE id=$1", [t2]);
    expect(exp).toEqual({ phone_verified: true, long: true });
  });

  it('an expired code is refused', async () => {
    const s = await shop();
    const t = await token(s, { verified: false, expires: '-1 minute' });
    const r = await asServiceRole(async () => (await one('SELECT public.svc_web_checkout_verify($1,$2,$3) r', [t, '+2348011111111', 'hash-ok'])).r);
    expect(r).toEqual({ error: 'token_expired' });
  });

  it('places a pending web order, uses the token once, links the customer by phone, and replays', async () => {
    const s = await shop(10);
    const t = await token(s);
    const r = await asServiceRole(() => place(db, t, s));
    expect(r.order_id).toBeTruthy();
    const o = await one('SELECT status, channel, delivery_phone, total_amount FROM orders WHERE id=$1', [r.order_id]);
    expect(o).toEqual({ status: 'pending', channel: 'web', delivery_phone: '+2348011111111', total_amount: '200.00' });
    expect((await one('SELECT stock_quantity FROM products WHERE id=$1', [s.product])).stock_quantity).toBe(8);
    const tk = await one('SELECT used_at IS NOT NULL used, order_id FROM web_checkout_tokens WHERE id=$1', [t]);
    expect(tk).toEqual({ used: true, order_id: r.order_id });
    const cp = await one('SELECT name, email FROM customer_profiles WHERE business_id=$1 AND phone=$2', [s.business, '+2348011111111']);
    expect(cp).toEqual({ name: 'Ada Obi', email: null });
    expect(Number((await one("SELECT count(*) c FROM web_order_events WHERE order_id=$1 AND type='checkout_created'", [r.order_id])).c)).toBe(1);

    const again = await asServiceRole(() => place(db, t, s));
    expect(again).toMatchObject({ replay: true, order_id: r.order_id });
    expect(Number((await one('SELECT count(*) c FROM orders WHERE business_id=$1', [s.business])).c)).toBe(1);
  });

  it('a failure leaves the token unused so the customer can retry', async () => {
    const s = await shop(1);
    const t = await token(s);
    await expect(asServiceRole(() => place(db, t, s, order(s, 2)))).rejects.toThrow(/insufficient_stock|out_of_stock|stock/);
    expect((await one('SELECT used_at FROM web_checkout_tokens WHERE id=$1', [t])).used_at).toBeNull();
    expect(Number((await one('SELECT count(*) c FROM orders WHERE business_id=$1', [s.business])).c)).toBe(0);
    const ok = await asServiceRole(() => place(db, t, s, order(s, 1)));
    expect(ok.order_id).toBeTruthy();
  });

  it('a wrong total is refused and does not use the token', async () => {
    const s = await shop();
    const t = await token(s);
    await expect(asServiceRole(() => place(db, t, s, { ...order(s), total_amount: 1 }))).rejects.toThrow();
    expect((await one('SELECT used_at FROM web_checkout_tokens WHERE id=$1', [t])).used_at).toBeNull();
  });

  it('refuses unverified, expired and other-business tokens', async () => {
    const s = await shop(); const other = await shop();
    expect(await asServiceRole(async () => place(db, await token(s, { verified: false }), s))).toEqual({ error: 'not_verified' });
    expect(await asServiceRole(async () => place(db, await token(s, { expires: '-1 minute' }), s))).toEqual({ error: 'token_expired' });
    expect(await asServiceRole(async () => place(db, await token(other), s))).toEqual({ error: 'token_not_found' });
  });

  it('one unpaid web order per phone, ten per shop', async () => {
    const s = await shop(100);
    const first = await asServiceRole(async () => place(db, await token(s), s, order(s, 1)));
    const blocked = await asServiceRole(async () => place(db, await token(s), s, order(s, 1)));
    expect(blocked).toEqual({ error: 'unpaid_order_exists', order_id: first.order_id });
    for (let i = 2; i <= 10; i++) {
      const r = await asServiceRole(async () => place(db, await token(s, { phone: `+23480111111${String(i).padStart(2, '0')}` }), s, order(s, 1)));
      expect(r.order_id).toBeTruthy();
    }
    const busy = await asServiceRole(async () => place(db, await token(s, { phone: '+2348022222222' }), s, order(s, 1)));
    expect(busy).toEqual({ error: 'shop_busy' });
  });

  it('a promo code is used once per phone (checked inside the order transaction)', async () => {
    const s = await shop(100);
    const promo = (await one(`INSERT INTO promo_codes(business_id,code,discount_type,discount_value,is_active)
      VALUES($1,'TEN','fixed',10,true) RETURNING id`, [s.business])).id;
    const withPromo = { total_amount: 90, discount_amount: 10, promo_code_id: promo,
      items: [{ product_id: s.product, quantity: 1, unit_price: 100 }] };
    const first = await asServiceRole(async () => place(db, await token(s), s, withPromo as never));
    expect(first.order_id).toBeTruthy();
    await q("UPDATE orders SET status='confirmed' WHERE id=$1", [first.order_id]);
    const t2 = await token(s);
    expect(await asServiceRole(() => place(db, t2, s, withPromo as never))).toEqual({ error: 'promo_already_used' });
    expect((await one('SELECT used_at FROM web_checkout_tokens WHERE id=$1', [t2])).used_at).toBeNull();
    // Without the promo the same phone can order again.
    expect((await asServiceRole(() => place(db, t2, s, order(s, 1)))).order_id).toBeTruthy();
  });

  it('code sends: overlapping requests never pass the per-shop limit of 3', async () => {
    const s = await shop();
    const phone = '+2348077777777';
    const conns = Array.from({ length: 6 }, () => new Client({ connectionString: url }));
    await Promise.all(conns.map(c => c.connect()));
    try {
      await Promise.all(conns.map(c => c.query('SET ROLE service_role')));
      const results = await Promise.all(conns.map(c => c.query(
        `SELECT public.svc_web_checkout_issue_token($1,$2,'Ada','Obi',NULL,'h',NULL,now() + interval '10 minutes') r`, [s.business, phone],
      ).then(x => x.rows[0].r)));
      expect(results.filter(r => r.token_id)).toHaveLength(3);
      expect(results.filter(r => r.error === 'too_many')).toHaveLength(3);
      expect(Number((await one('SELECT count(*) c FROM web_checkout_tokens WHERE phone_e164=$1', [phone])).c)).toBe(3);
    } finally { await Promise.all(conns.map(c => c.end())); }
  });

  it('two checkouts for one phone at the same moment make exactly one order', async () => {
    const s = await shop(100);
    const [t1, t2] = [await token(s), await token(s)];
    const conns = [new Client({ connectionString: url }), new Client({ connectionString: url })];
    await Promise.all(conns.map(c => c.connect()));
    try {
      await Promise.all(conns.map(c => c.query('SET ROLE service_role')));
      const results = await Promise.all([place(conns[0], t1, s, order(s, 1)), place(conns[1], t2, s, order(s, 1))]);
      expect(results.filter(r => r.order_id && !r.error)).toHaveLength(1);
      expect(results.filter(r => r.error === 'unpaid_order_exists')).toHaveLength(1);
      expect(Number((await one('SELECT count(*) c FROM orders WHERE business_id=$1', [s.business])).c)).toBe(1);
    } finally { await Promise.all(conns.map(c => c.end())); }
  });

  it('email: a confirmed email goes on a new customer, never replaces an existing one, and an unconfirmed one is never stored on the customer', async () => {
    const s = await shop(100);
    const t = await token(s, { email: 'ada@example.test' });
    await q("UPDATE web_checkout_tokens SET email_code_hash='email-ok' WHERE id=$1", [t]);
    const v = await asServiceRole(async () => (await one('SELECT public.svc_web_checkout_verify_email($1,$2) r', [t, 'email-ok'])).r);
    expect(v).toEqual({ verified: true });
    await asServiceRole(() => place(db, t, s, order(s, 1)));
    expect((await one('SELECT email FROM customer_profiles WHERE business_id=$1 AND phone=$2', [s.business, '+2348011111111'])).email).toBe('ada@example.test');

    const s2 = await shop(100);
    await q("INSERT INTO customer_profiles(business_id,phone,name,email) VALUES($1,'+2348011111111','Old','old@example.test')", [s2.business]);
    await asServiceRole(async () => place(db, await token(s2, { email: 'new@example.test', emailVerified: true }), s2, order(s2, 1)));
    expect((await one('SELECT name, email FROM customer_profiles WHERE business_id=$1', [s2.business]))).toEqual({ name: 'Old', email: 'old@example.test' });

    const s3 = await shop(100);
    await asServiceRole(async () => place(db, await token(s3, { email: 'unconfirmed@example.test' }), s3, order(s3, 1)));
    expect((await one('SELECT email FROM customer_profiles WHERE business_id=$1', [s3.business])).email).toBeNull();
  });
});
