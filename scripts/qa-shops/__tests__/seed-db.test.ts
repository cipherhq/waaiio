/**
 * QA-shop seed (#1666 r5 S12, #1665 S8) on real PostgreSQL 17 with the full migration replay
 * (catalog-oracle clone), through the app-shaped service client. FAILS, never skips, without
 * TEST_DATABASE_URL. Proves the seed writes rows the final schema accepts, refuses a database
 * without the staging designated channel, never overwrites a shop, and is idempotent.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createPgSupabase } from '../../../lib/__tests__/helpers/pg-supabase';
import { STAGING_SHARED_WHATSAPP_CHANNEL } from '../../../lib/channels/staging-whatsapp-routing';
import { applySeed, buildSeedPlan, KIND, QA_PLAN_PERIOD_END, QA_SHOP_PHONES, QA_STAFF_PHONE, qaId, SHOP_NO, type EnsureOwner } from '../seed';
import { QA_SHOPS, QA_SHOP_IDS } from '../shops';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('Disposable PostgreSQL required for the QA seed test (TEST_DATABASE_URL)');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const QUICK_TRIM = qaId(KIND.service, SHOP_NO.salon, 2);
const pool = new pg.Pool({ connectionString: url, max: 4 });
const db = createPgSupabase(pool) as unknown as SupabaseClient;
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
const creds = Object.fromEntries((Object.keys(QA_SHOPS) as Array<keyof typeof QA_SHOPS>)
  .map(k => [k, { email: `qa-${k}-owner@example.test`, password: 'synthetic-password-1' }])) as Parameters<typeof applySeed>[2];
const created: string[] = [];
const ensureOwner: EnsureOwner = async (_key, { email }) => {
  const found = await q('SELECT id FROM auth.users WHERE email = $1', [email]);
  if (found.length) return found[0].id;
  const id = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, email]);
  created.push(id);
  return id;
};
const counts = async () => (await q(`SELECT
  (SELECT count(*) FROM businesses WHERE id = ANY($1::uuid[]))::int AS businesses,
  (SELECT count(*) FROM products WHERE business_id = ANY($1::uuid[]))::int AS products,
  (SELECT count(*) FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.business_id = ANY($1::uuid[]))::int AS variants,
  (SELECT count(*) FROM delivery_zones WHERE business_id = ANY($1::uuid[]))::int AS zones,
  (SELECT count(*) FROM services WHERE business_id = ANY($1::uuid[]))::int AS services,
  (SELECT count(*) FROM business_staff WHERE business_id = ANY($1::uuid[]))::int AS staff,
  (SELECT count(*) FROM seating_resources WHERE business_id = ANY($1::uuid[]))::int AS seating,
  (SELECT count(*) FROM business_bank_accounts WHERE business_id = ANY($1::uuid[]))::int AS bank,
  (SELECT count(*) FROM subscriptions WHERE business_id = ANY($1::uuid[]))::int AS subs,
  (SELECT count(*) FROM business_capabilities WHERE business_id = ANY($1::uuid[]))::int AS caps,
  (SELECT count(*) FROM whatsapp_config WHERE business_id = ANY($1::uuid[]))::int AS wconfig,
  (SELECT count(*) FROM auth.users WHERE email LIKE 'qa-%-owner@example.test')::int AS owners`, [QA_SHOP_IDS]))[0];

beforeAll(async () => {
  // Same rule as lib/__tests__/own-number-shared-bot-db.test.ts: the replay starts Supabase's default
  // service_role rights at migration 508, and hosted staging's older tables have them; tables added since
  // keep exactly the rights their migrations gave.
  const added = new Set(readdirSync('supabase/catalog-deltas').flatMap(f => JSON.parse(readFileSync(`supabase/catalog-deltas/${f}`, 'utf8')).changes)
    .filter((c: { identity: string; operation: string }) => c.operation === 'add' && c.identity.startsWith('table:public.')).map((c: { identity: string }) => c.identity.slice(13)));
  for (const { relname } of await q(`SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'`)) {
    if (!added.has(relname)) await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON public."${relname}" TO service_role`);
  }
  for (const t of ['businesses', 'whatsapp_channels']) {
    expect((await q(`SELECT count(*)::int AS n FROM ${t} WHERE id = ANY($1::uuid[])`, [[...QA_SHOP_IDS, STAGING_SHARED_WHATSAPP_CHANNEL.id]]))[0].n, `${t} must start without QA rows`).toBe(0);
  }
});
afterAll(async () => { await pool.end(); });

describe('QA-shop seed on the full schema', () => {
  it('refuses a database without the staging designated channel and writes nothing', async () => {
    await expect(applySeed(db, ensureOwner, creds)).rejects.toThrow(/designated staging shared WhatsApp channel/);
    expect(await counts()).toMatchObject({ businesses: 0, owners: 0 });
  });

  it('seeds the four shops the way the app provisions them', async () => {
    await q(`INSERT INTO whatsapp_channels (id, country_code, phone_number, channel_type, business_id, is_active, connection_status, provider)
             VALUES ($1, 'US', $2, 'shared', NULL, true, 'active', 'meta_cloud')`,
      [STAGING_SHARED_WHATSAPP_CHANNEL.id, STAGING_SHARED_WHATSAPP_CHANNEL.phoneDigits]);
    const report = await applySeed(db, ensureOwner, creds);
    expect(report).toHaveLength(4);
    expect(await counts()).toEqual({ businesses: 4, products: 3, variants: 3, zones: 3, services: 3, staff: 1, seating: 2, bank: 1, subs: 4, caps: 10, wconfig: 4, owners: 4 });

    const biz = await q(`SELECT id, name, slug, status::text, subscription_tier::text AS tier, country_code, payment_gateway, wa_method,
      assigned_channel_id, owner_id, metadata, payout_mode FROM businesses WHERE id = ANY($1::uuid[]) ORDER BY id`, [QA_SHOP_IDS]);
    expect(biz.map(b => [b.name, b.status, b.tier, b.country_code, b.payment_gateway])).toEqual([
      ['QA Kitchen', 'active', 'growth', 'NG', 'paystack'], ['QA Salon', 'active', 'business', 'US', 'stripe'],
      ['QA Boutique', 'active', 'free', 'US', 'stripe'], ['QA Lounge', 'active', 'business', 'NG', 'paystack']]);
    for (const b of biz) {
      expect(b.assigned_channel_id).toBe(STAGING_SHARED_WHATSAPP_CHANNEL.id);
      expect(b.wa_method).toBe('shared');
      expect(b.payout_mode).toBe('platform_managed'); // Waaiio-owned route for all four
      expect(b.metadata.qa_seed).toBe('1666');
    }
    expect(new Set(biz.map(b => b.owner_id)).size).toBe(4);
    // Owner logins become merchant profiles through the app's own auth trigger.
    expect((await q(`SELECT count(*)::int AS n FROM profiles WHERE id = ANY($1::uuid[]) AND role = 'restaurant_owner'`, [biz.map(b => b.owner_id)]))[0].n).toBe(4);
    // No connected account is faked.
    expect((await q('SELECT count(*)::int AS n FROM payout_accounts WHERE business_id = ANY($1::uuid[])', [QA_SHOP_IDS]))[0].n).toBe(0);
    expect((await q('SELECT count(*)::int AS n FROM business_payment_credentials WHERE business_id = ANY($1::uuid[])', [QA_SHOP_IDS]))[0].n).toBe(0);
  });

  it('gives the paid plans only as Owner decided: active, far-future end, qa_seed marker, no provider ids', async () => {
    const subs = await q(`SELECT business_id, plan::text, status::text, amount, current_period_end, metadata, gateway,
      paystack_subscription_code, stripe_subscription_id, flutterwave_subscription_id FROM subscriptions WHERE business_id = ANY($1::uuid[])`, [QA_SHOP_IDS]);
    for (const s of subs) {
      expect(s.status).toBe('active');
      expect(s.amount).toBe(0);
      expect(s.metadata.qa_seed).toBe('1666');
      expect([s.gateway, s.paystack_subscription_code, s.stripe_subscription_id, s.flutterwave_subscription_id]).toEqual([null, null, null, null]);
      if (s.plan !== 'free') expect(new Date(s.current_period_end).toISOString()).toBe(QA_PLAN_PERIOD_END);
    }
    expect(subs.filter(s => s.plan !== 'free').map(s => s.business_id).sort()).toEqual([QA_SHOPS.kitchen.id, QA_SHOPS.salon.id, QA_SHOPS.lounge.id].sort());
  });

  it('has the fixtures the robots need: pickup item, deposit service with staff, an out-of-stock size, reservable tables', async () => {
    expect((await q(`SELECT count(*)::int AS n FROM delivery_zones WHERE business_id = $1 AND is_pickup AND is_active AND NOT is_negotiable`, [QA_SHOPS.kitchen.id]))[0].n).toBe(1);
    expect((await q(`SELECT count(*)::int AS n FROM products WHERE business_id = $1 AND is_active AND available_days IS NULL AND deleted_at IS NULL`, [QA_SHOPS.kitchen.id]))[0].n).toBe(2);
    const [dep] = await q(`SELECT price, deposit_amount, requires_staff, staff_ids FROM services WHERE business_id = $1 AND deposit_amount > 0`, [QA_SHOPS.salon.id]);
    expect(dep.deposit_amount).toBeLessThanOrEqual(dep.price);
    const [staff] = await q('SELECT id, is_rider, is_active FROM business_staff WHERE business_id = $1', [QA_SHOPS.salon.id]);
    expect(dep.staff_ids).toEqual([staff.id]);
    expect([staff.is_rider, staff.is_active]).toEqual([false, true]);
    const sizes = await q(`SELECT v.label, v.stock_quantity FROM product_variants v JOIN products p ON p.id = v.product_id WHERE p.business_id = $1 ORDER BY v.sort_order`, [QA_SHOPS.boutique.id]);
    expect(sizes).toEqual([{ label: 'S', stock_quantity: 50 }, { label: 'M', stock_quantity: 50 }, { label: 'L', stock_quantity: 0 }]);
    expect((await q(`SELECT count(*)::int AS n FROM business_capabilities WHERE business_id = $1 AND capability = 'table_reservation'`, [QA_SHOPS.lounge.id]))[0].n).toBe(1);
    // #1665 option A (Owner 2026-12-31): free Quick Trim, Kitchen's Pidgin, Boutique's one payment category.
    expect((await q(`SELECT price::float AS price, deposit_amount::float AS dep FROM services WHERE id = $1`, [QUICK_TRIM]))[0]).toEqual({ price: 0, dep: 0 });
    expect((await q('SELECT enabled_languages FROM ai_conversation_config WHERE business_id = $1', [QA_SHOPS.kitchen.id]))[0].enabled_languages).toEqual(['en', 'pcm']);
    expect(await q(`SELECT name, price::float AS price, billing_type FROM services WHERE business_id = $1 AND is_active`, [QA_SHOPS.boutique.id]))
      .toEqual([{ name: 'QA Payment', price: 15, billing_type: 'one_time' }]);
  });

  it('brings a shop seeded before the 2026-12-31 decision to the current plan, compare-and-set only', async () => {
    // As the earlier seed left staging: Lounge free, Quick Trim 25.
    await q(`UPDATE businesses SET subscription_tier = 'free' WHERE id = $1`, [QA_SHOPS.lounge.id]);
    await q(`UPDATE subscriptions SET plan = 'free', current_period_end = now() + interval '30 days', metadata = '{"qa_seed":"1666"}' WHERE business_id = $1`, [QA_SHOPS.lounge.id]);
    await q('UPDATE services SET price = 25 WHERE id = $1', [QUICK_TRIM]);
    await applySeed(db, ensureOwner, creds);
    expect((await q('SELECT subscription_tier::text AS t FROM businesses WHERE id = $1', [QA_SHOPS.lounge.id]))[0].t).toBe('business');
    const [sub] = await q('SELECT plan::text AS plan, status::text AS status, amount, current_period_end, metadata FROM subscriptions WHERE business_id = $1', [QA_SHOPS.lounge.id]);
    expect([sub.plan, sub.status, sub.amount, new Date(sub.current_period_end).toISOString(), sub.metadata.qa_seed]).toEqual(['business', 'active', 0, QA_PLAN_PERIOD_END, '1666']);
    expect((await q('SELECT price::float AS p FROM services WHERE id = $1', [QUICK_TRIM]))[0].p).toBe(0);
    // A value set by hand since (not the earlier seed's) is left alone.
    await q('UPDATE services SET price = 30 WHERE id = $1', [QUICK_TRIM]);
    await applySeed(db, ensureOwner, creds);
    expect((await q('SELECT price::float AS p FROM services WHERE id = $1', [QUICK_TRIM]))[0].p).toBe(30);
    await q('UPDATE services SET price = 0 WHERE id = $1', [QUICK_TRIM]);
  });

  it('moves the shop and staff phones off the chat numbers on a shop seeded with the earlier ones', async () => {
    const old = { kitchen: '+12025550101', salon: '+12025550102', boutique: '+12025550103', lounge: '+12025550104' };
    for (const [k, p] of Object.entries(old)) await q('UPDATE businesses SET phone = $2 WHERE id = $1', [QA_SHOPS[k as keyof typeof old].id, p]);
    await q(`UPDATE business_staff SET phone = '+12025550112' WHERE business_id = $1`, [QA_SHOPS.salon.id]);
    await applySeed(db, ensureOwner, creds);
    for (const k of Object.keys(old) as Array<keyof typeof old>) {
      expect((await q('SELECT phone FROM businesses WHERE id = $1', [QA_SHOPS[k].id]))[0].phone).toBe(QA_SHOP_PHONES[k]);
    }
    expect((await q('SELECT phone FROM business_staff WHERE business_id = $1', [QA_SHOPS.salon.id]))[0].phone).toBe(QA_STAFF_PHONE);
  });

  it('keeps a language row QA Kitchen already has, without failing, and reports a missing language', async () => {
    await q('DELETE FROM ai_conversation_config WHERE business_id = $1', [QA_SHOPS.kitchen.id]);
    const [{ id }] = await q(`INSERT INTO ai_conversation_config (business_id, enabled_languages) VALUES ($1, ARRAY['en']) RETURNING id`, [QA_SHOPS.kitchen.id]);
    const report = await applySeed(db, ensureOwner, creds);
    expect(await q('SELECT id, enabled_languages FROM ai_conversation_config WHERE business_id = $1', [QA_SHOPS.kitchen.id])).toEqual([{ id, enabled_languages: ['en'] }]);
    expect(report.filter(l => /QA Kitchen: kept its existing language settings, which lack pcm/.test(l))).toHaveLength(1);
    await q(`UPDATE ai_conversation_config SET enabled_languages = ARRAY['en','pcm'] WHERE business_id = $1`, [QA_SHOPS.kitchen.id]);
    expect((await applySeed(db, ensureOwner, creds)).some(l => l.includes('language settings'))).toBe(false);
  });

  it('is idempotent and never overwrites what a person changed since', async () => {
    await q(`UPDATE products SET price = 1234 WHERE id = $1`, [buildSeedPlan()[0].rows[0].row.id]);
    const before = await counts();
    await applySeed(db, ensureOwner, creds);
    expect(await counts()).toEqual(before);
    expect((await q('SELECT price FROM products WHERE id = $1', [buildSeedPlan()[0].rows[0].row.id]))[0].price).toBe(1234);
  });

  it('refuses a fixed id that holds another business, and a slug taken by another business', async () => {
    await q(`UPDATE businesses SET name = 'Someone Else' WHERE id = $1`, [QA_SHOPS.lounge.id]);
    await expect(applySeed(db, ensureOwner, creds)).rejects.toThrow(/exists with another name/);
    await q(`UPDATE businesses SET name = 'QA Lounge' WHERE id = $1`, [QA_SHOPS.lounge.id]);

    // Another business holds QA Lounge's slug: refused, and that business is left untouched.
    const other = randomUUID();
    const [{ owner_id: ownerId }] = await q('SELECT owner_id FROM businesses WHERE id = $1', [QA_SHOPS.lounge.id]);
    await q(`UPDATE businesses SET slug = 'qa-lounge-moved' WHERE id = $1`, [QA_SHOPS.lounge.id]);
    await q(`INSERT INTO businesses (id, owner_id, name, slug, address, city, phone) VALUES ($1, $2, 'Other Shop', 'qa-lounge', 'x', 'x', '+12025550150')`, [other, ownerId]);
    await expect(applySeed(db, ensureOwner, creds)).rejects.toThrow(/slug qa-lounge belongs to another business/);
    expect((await q('SELECT name, slug FROM businesses WHERE id = $1', [other]))[0]).toEqual({ name: 'Other Shop', slug: 'qa-lounge' });
    await q('DELETE FROM businesses WHERE id = $1', [other]);
    await q(`UPDATE businesses SET slug = 'qa-lounge' WHERE id = $1`, [QA_SHOPS.lounge.id]);
  });
});
