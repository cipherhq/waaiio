/**
 * Seeds the four shared staging QA shops (#1666 r5 S12, #1665 S8; Owner Q4 answer 2026-12-29).
 * STAGING ONLY. Running it needs its own Owner OK; building it does not.
 *
 *   npx tsx scripts/qa-shops/seed.ts            # dry run: prints the plan, writes nothing
 *   npx tsx scripts/qa-shops/seed.ts --apply    # writes (idempotent)
 *
 * Environment: NEXT_PUBLIC_SUPABASE_URL (must be the staging project), SUPABASE_SERVICE_ROLE_KEY, and per
 * shop QA_<KITCHEN|SALON|BOUTIQUE|LOUNGE>_OWNER_EMAIL / _OWNER_PASSWORD (Owner-controlled addresses; never
 * printed). Nothing secret or personal is printed: only shop names, ids, slugs, plans and payment routes.
 *
 * Mirrors the app's own sign-up path (app/api/onboarding/register → lib/onboarding/provision-business.ts,
 * then the free-plan verify): business (pending, free, shared) → staging designated shared number →
 * whatsapp_config → capabilities → subscription → active. Plans (Owner decision 2026-12-30, option A,
 * recorded on the 3b PR): QA Kitchen is Pro and QA Salon Premium through one `subscriptions` row each,
 * status active, a far-future period end, metadata `qa_seed`, no provider ids. All four shops are on the
 * Waaiio-owned payment route. QA Boutique becomes merchant-connected only when the Owner connects a Stripe
 * test account through staging's own connect flow; this script never fakes that connection.
 *
 * Safety: refuses any Supabase project but staging (and the production one by name), and refuses to run
 * unless the designated staging shared WhatsApp channel exists exactly (it does not exist in production).
 * Every row has a fixed id; existing rows are never overwritten or deleted. Prices are synthetic.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { getPayoutLimit } from '@/lib/constants';
import { resolveCountryGateway } from '@/lib/payments/gateway-resolver';
import { loadStagingDesignatedChannel, STAGING_SHARED_WHATSAPP_CHANNEL } from '@/lib/channels/staging-whatsapp-routing';
import { slugifyProductName } from '@/lib/shop/product-slug';
import { newPasswordProblem } from '@/lib/password-policy';
import { QA_SHOPS, type QaShop, type QaShopKey } from './shops';
import { assertStagingSupabaseUrl } from '../robot/target-guard';

export const SEED_MARKER = 'qa_seed';
export const SEED_ISSUE = '1666';
/** Far-future end for the seeded paid plans, so the expiry job never downgrades them. */
export const QA_PLAN_PERIOD_END = '2099-12-31T00:00:00.000Z';
/**
 * #1665 review: the shops' and staff phones sit inside the tester's reserved slice but on no chat,
 * group or canary number (chats 0101–0120, groups 0150–0152, canary 0160), so nothing sent to a shop
 * or its staff is ever read as a chat's reply.
 */
export const QA_SHOP_PHONES: Record<QaShopKey, string> = { kitchen: '+12025550171', salon: '+12025550172', boutique: '+12025550173', lounge: '+12025550174' };
export const QA_STAFF_PHONE = '+12025550175';
const EARLIER_SHOP_PHONES: Record<QaShopKey, string> = { kitchen: '+12025550101', salon: '+12025550102', boutique: '+12025550103', lounge: '+12025550104' };

/** Fixed ids: 0a0a1666-<kind>-4000-8000-<shop 4><n 8>. Kind 0000 with shop 0000 is the business id. */
export function qaId(kind: number, shop: number, n: number): string {
  const h = (v: number, w: number) => v.toString(16).padStart(w, '0');
  return `0a0a1666-${h(kind, 4)}-4000-8000-${h(shop, 4)}${h(n, 8)}`;
}
export const KIND = { product: 1, variant: 2, zone: 3, staff: 4, service: 5, seating: 6, bank: 7, languages: 8 } as const;
export const SHOP_NO: Record<QaShopKey, number> = { kitchen: 1, salon: 2, boutique: 3, lounge: 4 };

const ALL_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
const hours = (open: string, close: string) => Object.fromEntries(ALL_DAYS.map(d => [d, { open, close }]));

type Row = Record<string, unknown>;
export interface ShopPlan {
  shop: QaShop;
  category: string;
  botCode: string;
  city: string; state: string; address: string; timezone: string;
  /** Fictional, inside the conversation tester's reserved slice +1 202 555 0100–0189 (#1665 S4). */
  phone: string;
  tier: 'free' | 'growth' | 'business';
  capabilities: string[];
  metadata: Row;
  operatingHours: Row;
  route: string;
  /** `onConflict`: the row's natural key when it is not `id` (a table with one row per business). */
  rows: Array<{ table: string; row: Row; onConflict?: string }>;
  /**
   * Owner decision 2026-12-31 (#1665 option A): brings a shop seeded before that decision to this
   * plan. Compare-and-set: a row changes only while it still holds the earlier seed's value (`from`),
   * so a fresh seed and a second run change nothing, and a value someone set by hand is left alone.
   */
  updates?: Array<{ table: string; key: string; value: string; from: Row; set: Row }>;
}

/** The whole seed as data. Pure, so tests can check it without a database. */
export function buildSeedPlan(): ShopPlan[] {
  const k = QA_SHOPS.kitchen, s = QA_SHOPS.salon, b = QA_SHOPS.boutique, l = QA_SHOPS.lounge;
  const product = (shop: QaShopKey, n: number, name: string, price: number, extra: Row = {}): Row => ({
    id: qaId(KIND.product, SHOP_NO[shop], n), business_id: QA_SHOPS[shop].id, name, slug: slugifyProductName(name),
    description: 'QA test item', price, category: 'QA', sort_order: n, is_active: true, ...extra,
  });
  const zone = (shop: QaShopKey, n: number, name: string, price: number, isPickup: boolean): Row => ({
    id: qaId(KIND.zone, SHOP_NO[shop], n), business_id: QA_SHOPS[shop].id, name, price, is_pickup: isPickup,
    is_negotiable: false, is_active: true, sort_order: n, estimated_time: isPickup ? '20 minutes' : '1 hour',
  });
  const staffId = qaId(KIND.staff, SHOP_NO.salon, 1);
  /** Moves a phone the earlier seed set (0101–0104, staff 0112: the same numbers as chats c01–c04 and c12). */
  const phoneMoves = (key: QaShopKey) => [
    { table: 'businesses', key: 'id', value: QA_SHOPS[key].id, from: { phone: EARLIER_SHOP_PHONES[key] }, set: { phone: QA_SHOP_PHONES[key] } },
  ];
  const boutiqueTee = qaId(KIND.product, SHOP_NO.boutique, 1);
  const waaiioOwned = 'Waaiio-owned (customer pays Waaiio; admin settles the merchant)';
  return [
    {
      shop: k, category: 'food_delivery', botCode: 'QA-KITCHEN', city: 'Lagos', state: 'Lagos',
      address: '1 QA Street, Victoria Island', timezone: 'Africa/Lagos', phone: QA_SHOP_PHONES.kitchen, tier: 'growth',
      capabilities: ['ordering', 'payment', 'delivery'],
      metadata: { web_shop_enabled: true, bank_transfer_enabled: true },
      operatingHours: hours('00:00', '23:59'), route: waaiioOwned,
      rows: [
        { table: 'products', row: product('kitchen', 1, 'QA Jollof Rice', 1000) },
        { table: 'products', row: product('kitchen', 2, 'QA Chapman', 500) },
        { table: 'delivery_zones', row: zone('kitchen', 1, 'QA Pickup', 0, true) },
        { table: 'delivery_zones', row: zone('kitchen', 2, 'QA Delivery Zone', 500, false) },
        { table: 'business_bank_accounts', row: {
          id: qaId(KIND.bank, SHOP_NO.kitchen, 1), business_id: k.id, bank_name: 'QA Test Bank',
          account_number: '0000000000', account_name: 'QA Kitchen', bank_code: null, is_default: true, is_active: true,
        } },
        // #1665 F9 (Owner 2026-12-31): Pidgin, one of the growth plan's extra languages, for the Pidgin chats.
        // One row per business (UNIQUE business_id): a row QA Kitchen already has is kept, and the report says so.
        { table: 'ai_conversation_config', onConflict: 'business_id', row: { id: qaId(KIND.languages, SHOP_NO.kitchen, 1), business_id: k.id, enabled_languages: ['en', 'pcm'] } },
      ],
      updates: phoneMoves('kitchen'),
    },
    {
      shop: s, category: 'salon', botCode: 'QA-SALON', city: 'Brooklyn', state: 'NY', address: '2 QA Street',
      timezone: 'America/New_York', phone: QA_SHOP_PHONES.salon, tier: 'business',
      capabilities: ['scheduling', 'appointment', 'payment', 'staff'],
      metadata: {}, operatingHours: hours('08:00', '20:00'), route: waaiioOwned,
      rows: [
        { table: 'business_staff', row: { id: staffId, business_id: s.id, name: 'QA Stylist', role: 'stylist', is_active: true, schedule: {}, phone: QA_STAFF_PHONE, is_rider: false } },
        { table: 'services', row: {
          id: qaId(KIND.service, SHOP_NO.salon, 1), business_id: s.id, name: 'QA Deposit Cut', description: 'QA test service with a deposit',
          price: 50, deposit_required: true, deposit_amount: 10, duration_minutes: 60, billing_type: 'one_time', status: 'active',
          is_active: true, requires_staff: true, staff_ids: [staffId], allow_staff_selection: false, sort_order: 0,
        } },
        { table: 'services', row: {
          // #1665 c06 (Owner 2026-12-31): free, so the booking is confirmed without any payment.
          id: qaId(KIND.service, SHOP_NO.salon, 2), business_id: s.id, name: 'QA Quick Trim', description: 'QA test service, no payment',
          price: 0, deposit_required: false, deposit_amount: 0, duration_minutes: 30, billing_type: 'one_time', status: 'active',
          is_active: true, requires_staff: true, staff_ids: [staffId], allow_staff_selection: false, sort_order: 1,
        } },
      ],
      updates: [{ table: 'services', key: 'id', value: qaId(KIND.service, SHOP_NO.salon, 2),
        from: { price: 25 }, set: { price: 0, description: 'QA test service, no payment' } },
        ...phoneMoves('salon'),
        { table: 'business_staff', key: 'id', value: staffId, from: { phone: '+12025550112' }, set: { phone: QA_STAFF_PHONE } }],
    },
    {
      shop: b, category: 'shop', botCode: 'QA-BOUTIQUE', city: 'Austin', state: 'TX', address: '3 QA Street',
      timezone: 'America/Chicago', phone: QA_SHOP_PHONES.boutique, tier: 'free', capabilities: ['ordering', 'payment'],
      metadata: { web_shop_enabled: true }, operatingHours: hours('09:00', '18:00'), route: `${waaiioOwned}; merchant-connected only after the Owner connects a Stripe test account on staging`,
      rows: [
        { table: 'products', row: product('boutique', 1, 'QA T-Shirt', 0, { has_variants: true, variant_options: [{ name: 'Size', values: ['S', 'M', 'L'] }] }) },
        ...(['S', 'M', 'L'] as const).map((size, i) => ({ table: 'product_variants', row: {
          id: qaId(KIND.variant, SHOP_NO.boutique, i + 1), product_id: boutiqueTee, label: size, price: 20,
          stock_quantity: size === 'L' ? 0 : 50, is_active: true, sort_order: i, options: { Size: size },
        } })),
        { table: 'delivery_zones', row: zone('boutique', 1, 'QA Delivery Zone', 5, false) },
        // #1665 c14 (Owner 2026-12-31): one payment category for "Make a Payment"; synthetic amount.
        { table: 'services', row: {
          id: qaId(KIND.service, SHOP_NO.boutique, 1), business_id: b.id, name: 'QA Payment', description: 'QA test payment category',
          price: 15, billing_type: 'one_time', status: 'active', is_active: true, sort_order: 0,
        } },
      ],
      updates: phoneMoves('boutique'),
    },
    {
      shop: l, category: 'lounge', botCode: 'QA-LOUNGE', city: 'Lagos', state: 'Lagos', address: '4 QA Street, Lekki',
      // #1665 c16 (Owner 2026-12-31): business, the plan that offers every checked language.
      timezone: 'Africa/Lagos', phone: QA_SHOP_PHONES.lounge, tier: 'business', capabilities: ['table_reservation'],
      metadata: {}, operatingHours: hours('12:00', '23:00'), route: 'no payment (reservations only)',
      rows: [1, 2].map(n => ({ table: 'seating_resources', row: {
        id: qaId(KIND.seating, SHOP_NO.lounge, n), business_id: l.id, name: n === 1 ? 'QA Table for 2' : 'QA Booth for 6',
        resource_type: n === 1 ? 'table' : 'booth', capacity: n === 1 ? 2 : 6, min_party_size: 1,
        reservation_duration_minutes: 120, deposit_amount: 0, payment_mode: 'deposit', is_active: true, sort_order: n,
      } })),
      updates: [
        ...phoneMoves('lounge'),
        { table: 'businesses', key: 'id', value: l.id, from: { subscription_tier: 'free' }, set: { subscription_tier: 'business' } },
        { table: 'subscriptions', key: 'business_id', value: l.id, from: { plan: 'free' }, set: {
          plan: 'business', current_period_end: QA_PLAN_PERIOD_END,
          metadata: { [SEED_MARKER]: SEED_ISSUE, note: 'Owner decision 2026-12-30: QA plan given by the seed, no payment' } } },
      ],
    },
  ];
}

export interface OwnerCredentials { email: string; password: string }
export type EnsureOwner = (key: QaShopKey, creds: OwnerCredentials) => Promise<string>;

/** Reads each shop's owner login from the environment; throws naming the variable, never its value. */
export function ownerCredentialsFromEnv(env: NodeJS.ProcessEnv): Record<QaShopKey, OwnerCredentials> {
  const out = {} as Record<QaShopKey, OwnerCredentials>;
  for (const key of Object.keys(QA_SHOPS) as QaShopKey[]) {
    const p = `QA_${key.toUpperCase()}_OWNER`;
    const email = (env[`${p}_EMAIL`] ?? '').trim().toLowerCase();
    const password = env[`${p}_PASSWORD`] ?? '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`${p}_EMAIL is missing or not an email address`);
    if (newPasswordProblem(password)) throw new Error(`${p}_PASSWORD does not meet the password rule`);
    out[key] = { email, password };
  }
  if (new Set(Object.values(out).map(c => c.email)).size !== 4) throw new Error('Each QA shop needs its own owner email');
  return out;
}

/** Real owner creation: finds the user by email, or creates it confirmed (as app/api/auth/staging-signup does). */
export function supabaseEnsureOwner(db: SupabaseClient): EnsureOwner {
  return async (_key, { email, password }) => {
    for (let page = 1; page <= 50; page++) {
      const { data, error } = await db.auth.admin.listUsers({ page, perPage: 200 });
      if (error) throw new Error('Owner lookup failed');
      const found = data.users.find(u => (u.email ?? '').toLowerCase() === email);
      if (found) return found.id;
      if (data.users.length < 200) break;
    }
    const { data, error } = await db.auth.admin.createUser({ email, password, email_confirm: true });
    if (error || !data.user) throw new Error('Owner creation failed');
    return data.user.id;
  };
}

const fail = (what: string, error: { message?: string } | null | undefined): never => {
  throw new Error(`QA seed: ${what} failed${error?.message ? `: ${error.message}` : ''}`);
};

/** Applies the plan. Idempotent: inserts what is missing, activates what is pending, changes nothing else. */
export async function applySeed(db: SupabaseClient, ensureOwner: EnsureOwner, creds: Record<QaShopKey, OwnerCredentials>,
  plans: ShopPlan[] = buildSeedPlan()): Promise<string[]> {
  // Staging only: the designated staging number must exist exactly (production has no such row).
  const channel = await loadStagingDesignatedChannel(db);
  if (!channel || channel.id !== STAGING_SHARED_WHATSAPP_CHANNEL.id) {
    throw new Error('QA seed: the designated staging shared WhatsApp channel is missing or not ready. Not staging? Nothing was written.');
  }
  const report: string[] = [];
  for (const plan of plans) {
    const { shop } = plan;
    const { data: existing, error: exErr } = await db.from('businesses').select('id, name, owner_id, status').eq('id', shop.id).maybeSingle();
    if (exErr) fail(`${shop.name} lookup`, exErr);
    if (existing && existing.name !== shop.name) throw new Error(`QA seed: ${shop.id} exists with another name; refusing to touch it`);
    const { data: bySlug } = await db.from('businesses').select('id').eq('slug', shop.slug).maybeSingle();
    if (bySlug && bySlug.id !== shop.id) throw new Error(`QA seed: slug ${shop.slug} belongs to another business; refusing`);

    const ownerId = existing?.owner_id as string | undefined ?? await ensureOwner(shop.key, creds[shop.key]);
    const gateway = await resolveCountryGateway(db, shop.country);
    if (shop.country !== 'NG' && shop.country !== 'US') throw new Error('QA seed: unexpected country');
    if (!gateway.gateway || !gateway.currency) throw new Error(`QA seed: ${shop.country} has no active gateway (${'reason' in gateway ? gateway.reason : 'unknown'})`);
    const { data: template, error: tErr } = await db.from('category_templates').select('flow_type, default_greeting')
      .eq('key', plan.category).eq('is_active', true).maybeSingle();
    if (tErr || !template) fail(`${plan.category} category template`, tErr);

    // 1. Business, exactly as provisionPendingBusiness inserts it.
    if (!existing) {
      const { error } = await db.from('businesses').insert({
        id: shop.id, owner_id: ownerId, name: shop.name, slug: shop.slug, bot_code: plan.botCode, city: plan.city,
        state: plan.state, address: plan.address, phone: plan.phone, category: plan.category, flow_type: template!.flow_type,
        country_code: shop.country, timezone: plan.timezone, wa_method: 'shared', subscription_tier: 'free', status: 'pending',
        payment_gateway: gateway.gateway, verification_level: 'basic', payout_limit_monthly: getPayoutLimit(shop.country, 'basic'),
        operating_hours: plan.operatingHours, description: `${shop.name}: shared staging test shop (${shop.usedBy}).`,
        metadata: { ...plan.metadata, [SEED_MARKER]: SEED_ISSUE },
      });
      if (error) fail(`${shop.name} insert`, error);
    }

    // 2. Staging designated shared number, the app's first-assignment update (never replaces an assignment).
    const { data: cur } = await db.from('businesses').select('assigned_channel_id, whatsapp_channel_id').eq('id', shop.id).maybeSingle();
    if (!cur?.assigned_channel_id) {
      const { data: upd, error } = await db.from('businesses').update({ assigned_channel_id: channel.id })
        .eq('id', shop.id).is('assigned_channel_id', null).is('whatsapp_channel_id', null).select('id');
      if (error || !upd || upd.length !== 1) fail(`${shop.name} channel assignment`, error);
    } else if (cur.assigned_channel_id !== channel.id) {
      throw new Error(`QA seed: ${shop.name} is on another WhatsApp channel; refusing to change it`);
    }

    // 3. WhatsApp config and 4. capabilities (insert only what is missing).
    const greeting = String(template!.default_greeting || `Welcome to ${shop.name}! How can I help you today?`).replace('{{name}}', shop.name);
    const wc = await db.from('whatsapp_config').upsert({ business_id: shop.id, bot_greeting: greeting, auto_confirm: true },
      { onConflict: 'business_id', ignoreDuplicates: true });
    if (wc.error) fail(`${shop.name} whatsapp_config`, wc.error);
    const caps = await db.from('business_capabilities').upsert(
      plan.capabilities.map(c => ({ business_id: shop.id, capability: c, is_enabled: true })),
      { onConflict: 'business_id,capability', ignoreDuplicates: true });
    if (caps.error) fail(`${shop.name} capabilities`, caps.error);

    // 5. Subscription: free as the verify route writes it, or the Owner-approved QA paid plan.
    const paid = plan.tier !== 'free';
    const sub = await db.from('subscriptions').upsert({
      business_id: shop.id, plan: plan.tier, status: 'active', amount: 0, gateway: null, currency: gateway.currency,
      current_period_start: new Date().toISOString(),
      current_period_end: paid ? QA_PLAN_PERIOD_END : new Date(Date.now() + 30 * 86_400_000).toISOString(),
      billing_interval: 'month', metadata: { [SEED_MARKER]: SEED_ISSUE, ...(paid ? { note: 'Owner decision 2026-12-30: QA plan given by the seed, no payment' } : {}) },
    }, { onConflict: 'business_id', ignoreDuplicates: true });
    if (sub.error) fail(`${shop.name} subscription`, sub.error);

    // 6. Activate (only a pending shop; an active shop keeps whatever it has now).
    const act = await db.from('businesses').update({ status: 'active', subscription_tier: plan.tier }).eq('id', shop.id).eq('status', 'pending');
    if (act.error) fail(`${shop.name} activation`, act.error);

    // 7. Catalogue, insert-only.
    for (const { table, row, onConflict } of plan.rows) {
      const r = await db.from(table).upsert(row, { onConflict: onConflict ?? 'id', ignoreDuplicates: true });
      if (r.error) fail(`${shop.name} ${table}`, r.error);
    }

    // 8. Owner decision 2026-12-31: compare-and-set updates for a shop seeded before it.
    for (const u of plan.updates ?? []) {
      const r = await db.from(u.table).update(u.set).eq(u.key, u.value).match(u.from);
      if (r.error) fail(`${shop.name} ${u.table} update`, r.error);
    }

    // 9. A language row the shop already had is kept as it is: say when it lacks a language the chats need.
    for (const { table, row } of plan.rows) {
      if (table !== 'ai_conversation_config') continue;
      const { data: cfg, error } = await db.from(table).select('enabled_languages').eq('business_id', shop.id).maybeSingle();
      if (error) fail(`${shop.name} ${table} check`, error);
      const missing = (row.enabled_languages as string[]).filter(l => !((cfg?.enabled_languages as string[] | null) ?? []).includes(l));
      if (missing.length) report.push(`${shop.name}: kept its existing language settings, which lack ${missing.join(', ')}; the chats that use them will fail until they are enabled`);
    }
    report.push(`${shop.name} | ${shop.id} | /${shop.slug} | ${plan.tier} | ${plan.route}`);
  }
  return report;
}

async function main(argv: string[]): Promise<number> {
  const apply = argv.includes('--apply');
  const plans = buildSeedPlan();
  console.log(apply ? 'QA seed: APPLY' : 'QA seed: dry run (no writes; pass --apply to write)');
  for (const p of plans) console.log(`- ${p.shop.name} ${p.shop.id} /${p.shop.slug} ${p.shop.country} plan=${p.tier} rows=${p.rows.length} route: ${p.route}`);
  if (!apply) return 0;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!url) throw new Error('NEXT_PUBLIC_SUPABASE_URL is required');
  assertStagingSupabaseUrl(url);
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error('SUPABASE_SERVICE_ROLE_KEY is required');
  const creds = ownerCredentialsFromEnv(process.env);
  const { createClient } = await import('@supabase/supabase-js');
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  for (const line of await applySeed(db, supabaseEnsureOwner(db), creds)) console.log(line);
  return 0;
}

if (process.argv[1] && /qa-shops\/seed\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then(c => { process.exitCode = c; }, e => { console.error(e instanceof Error ? e.message : 'QA seed failed'); process.exitCode = 1; });
}
