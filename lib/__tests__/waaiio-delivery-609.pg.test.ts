/**
 * M609: Waaiio Delivery PR-3 — money (requirements r3.1 PR-3: WD-M1, WD-M3, WD-M5, WD-M6 with Q6 = A, WD-M9, WD-M10;
 * NR1, NR2; AT-11, AT-11b, AT-11c, AT-13b, AT-16, AT-17).
 *
 * Real PostgreSQL, every migration replayed (a clone of the catalog oracle's database). M609 is applied again in
 * beforeAll: a re-run changes nothing. Payments are written as the payment authority writes them (service role, which
 * bypasses RLS; the table owner here), success is claimed through public.claim_payment_finalization_with_verified_fee
 * exactly as the Paystack path does, and the ledger is written through the public.svc_wdm_ wrapper as service_role.
 * Nothing is mocked.
 *
 *   catalog    column + CHECK, the two payments triggers, the ledger's RLS and grants, DB-002 for every function,
 *              the fee-basis check accepts exactly one new optional key
 *   guard      AT-11 (one payment = goods + delivery on B1), AT-11c (A-split, own gateway, Connect, Stripe, bank
 *              transfer, other currency, fee-basis routing refused), wrong / missing / forged delivery part, other shop,
 *              no record, pinned on update
 *   binding    the payment uses the quote (single use), AT-16 second payment refused, WD-M10 paid record refused,
 *              expired quote refused at creation
 *   ledger     AT-11b exact gateway-fee split from verified_gateway_fee (and the legacy gateway_fee), lock, replay,
 *              other payment, not successful, append-only guard, AT-17 no app role reads it, merchant revenue = goods
 *   rollback   the rollback removes exactly M609; M609 re-applies; a second run changes nothing
 * Fails, never skips, without its disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { splitGatewayFee } from '@/lib/waaiio-delivery/payment';
import { deliveryRefundStepUpParams } from '@/lib/waaiio-delivery/refund-step-up';
import { stableStringify } from '@/lib/admin-step-up';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M609 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const read = (f: string) => readFileSync(join(process.cwd(), f), 'utf8');
const MIGRATION = read('supabase/migrations/609_waaiio_delivery_money.sql');
pg.types.setTypeParser(1700, Number);
pg.types.setTypeParser(20, Number);
let pool: pg.Pool;
type Row = Record<string, any>;
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async (sql: string, args: unknown[] = []) => (await q(sql, args))[0];

async function asRole<T = Row>(role: 'service_role' | 'authenticated' | 'anon', sql: string, args: unknown[] = [], sub?: string): Promise<T[]> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (sub) await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub, role })]);
    await c.query(`SET LOCAL ROLE ${role}`);
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return rows as T[];
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const svc = async (fn: string, args: unknown[]) =>
  (await asRole<{ r: any }>('service_role', `SELECT public.${fn}(${args.map((_, i) => `$${i + 1}`).join(', ')}) AS r`, args))[0].r;

/** Superuser only: one statement with triggers off (fixtures the app builds through other guarded paths). */
async function replica(sql: string, args: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL session_replication_role = replica`);
    const { rows } = await c.query(sql, args);
    await c.query('COMMIT');
    return rows;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

const ADMIN = randomUUID();
const CENTRE = { lat: 6.5244, lng: 3.3792 };
const north = (lat: number, metres: number) => lat + metres / 111195;
const DROP = { lat: north(CENTRE.lat, 3000), lng: CENTRE.lng };
let LAGOS = '';
let CONFIG = '';
let serial = 0;
const phone = () => `23480${String(10_000_000 + Math.floor(Math.random() * 89_999_999)).slice(0, 8)}`;

/** The fixed-offset zone where it is 12:xx now (desk hours and the on-call day are read in the city's zone). */
function middayZone(now = new Date()): string {
  const off = ((12 - now.getUTCHours() + 36) % 24) - 12;
  return off === 0 ? 'Etc/GMT' : off > 0 ? `Etc/GMT-${off}` : `Etc/GMT+${-off}`;
}

/** An eligible Lagos shop on Waaiio's own Paystack (route B1), as in the M604 suite. */
async function shop() {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m609.test`]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@m609.test`]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier,
      latitude, longitude, payout_mode, feature_trial_ends_at)
    VALUES ($1, 'm609 shop', $2, $3, 'NG', '1 Test Road', 'Lagos', '+2348000002' || $4, 'active', 'growth', $5, $6,
      'platform_managed', now() + interval '7 days')`,
  [id, `m609-${id}`, owner, String(serial++ % 100).padStart(3, '0'), CENTRE.lat, CENTRE.lng]);
  await q(`INSERT INTO public.delivery_settings (business_id, prep_minutes) VALUES ($1, 0)`, [id]);
  const x = await svc('svc_wd_submit_pickup', [id, owner, `place-${randomUUID()}`, '12 Allen Avenue, Ikeja, Lagos',
    CENTRE.lat, CENTRE.lng, 'Blue gate', null, CENTRE.lat, CENTRE.lng, 'NG', false]);
  await svc('svc_wd_decide_pickup', [ADMIN, x.id, 'approve', null, null]);
  await q(`INSERT INTO public.waaiio_delivery_shop_settings (business_id, enabled, terms_version, terms_accepted_by, terms_accepted_at)
    VALUES ($1, true, 1, $2, now())`, [id, owner]);
  return { id, owner };
}

/** A pending order of `goods` naira with a Waaiio Delivery record from a fresh quote (the bot checkout's order). */
async function deliveryOrder(businessId: string, goods = 5000) {
  const p = phone();
  const qr = await svc('svc_wdq_create_quote', [businessId, randomUUID(), p, 'pin', DROP.lat, DROP.lng,
    '5 Bode Thomas Street, Surulere, Lagos, Nigeria', 'Surulere', null, 4200, goods * 100]);
  expect(qr.quote_id).toBeTruthy();
  const orderId = await plainOrder(businessId, goods, `+${p}`);
  await svc('svc_wdq_attach_quote', [qr.quote_id, orderId, businessId]);
  return { orderId, quoteId: qr.quote_id as string, feeMinor: Number(qr.fee_minor), delivery: Number(qr.fee_minor) / 100, goods };
}
async function plainOrder(businessId: string, goods = 5000, deliveryPhone: string | null = null) {
  const id = randomUUID();
  await q(`INSERT INTO public.orders (id, reference_code, business_id, user_id, status, total_amount, delivery_phone)
    VALUES ($1, $2, $3, (SELECT owner_id FROM public.businesses WHERE id = $3), 'pending', $4, $5)`,
  [id, `M9${id.slice(0, 8)}`, businessId, goods, deliveryPhone]);
  return id;
}

const FEE_BASIS = { payment_routing: 'platform', tier: 'growth', is_in_trial: true, custom_fee_percentage: null, custom_fee_flat: null };
/** A payment row as initializePayment / charge-saved write it (fee policy v1 pre-provider row unless v0 is asked). */
async function pay(o: { businessId: string; orderId: string | null; amount: number; delivery?: number | null;
  gateway?: string; currency?: string; metadata?: Record<string, unknown>; feeBasis?: Record<string, unknown> | null; v0?: boolean }) {
  const id = randomUUID();
  const basis = o.v0 ? null : (o.feeBasis === undefined
    ? { ...FEE_BASIS, ...(o.delivery != null ? { waaiio_delivery_amount: o.delivery } : {}) } : o.feeBasis);
  await q(`INSERT INTO public.payments (id, business_id, order_id, amount, waaiio_delivery_amount, currency, gateway, gateway_reference,
      status, payment_authority_version, fee_policy_version, transaction_category, fee_basis, provider_init_state, metadata, config_version_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'pending', 1, $9, 'ordering', $10, 'pre_dispatch', $11, $12)`,
  [id, o.businessId, o.orderId, o.amount, o.delivery ?? null, o.currency ?? 'NGN', o.gateway ?? 'paystack', `m609-${id}`,
    o.v0 ? 0 : 1, basis, { payment_origin: 'platform', ...(o.metadata ?? {}) }, o.v0 ? null : CONFIG]);
  return id;
}
/** Paystack says it succeeded and gives its fee: status success, then the verified-fee claim (Stage 1). */
async function succeed(paymentId: string, fee: number | null) {
  const p = await one(`SELECT gateway, gateway_reference, amount, currency FROM public.payments WHERE id = $1`, [paymentId]);
  await q(`UPDATE public.payments SET status = 'success', paid_at = now() WHERE id = $1`, [paymentId]);
  const r = await one(`SELECT public.claim_payment_finalization_with_verified_fee($1, $2, $3, $4, $5, $6, $7) AS r`,
    [paymentId, p.gateway, p.gateway_reference, p.amount, p.currency, fee !== null, fee]);
  expect(r.r.claimed).toBe(true);
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 10 });
  // M673 restates the refund dispatch function M609 pins; M622 and M617 restate its step-up list.
  // Roll back those later authorities newest first in this pristine disposable database to test M609 alone.
  if ((await one(`SELECT to_regprocedure('public.svc_claim_refund_recovery_673(uuid,uuid,uuid,uuid,text,boolean)') IS NOT NULL AS m673`)).m673) {
    await q(read('docs/ops/673-refund-recovery-lease-fence-rollback.sql'));
  }
  if ((await one(`SELECT to_regprocedure('private.late_payment_hand_close(uuid,text,text,date,text,uuid,text,uuid)') IS NOT NULL AS m622`)).m622) {
    await q(read('docs/ops/622-late-payment-tell-and-close-rollback.sql'));
  }
  if ((await one(`SELECT to_regclass('public.waaiio_delivery_jobs') IS NOT NULL AS m617`)).m617) {
    await q(read('docs/ops/617-waaiio-delivery-desk-rollback.sql'));
  }
  await q(MIGRATION);
  await q(MIGRATION); // a re-run changes nothing
  CONFIG = (await one(`INSERT INTO public.platform_config_versions (config_snapshot, effective_from)
    VALUES ('{"m609":true}'::jsonb, now()) RETURNING id`)).id;
  await q(`INSERT INTO auth.users (id, email, raw_app_meta_data) VALUES ($1, 'a609@test.example', '{"role":"admin"}')
    ON CONFLICT (id) DO NOTHING`, [ADMIN]);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, 'a609@test.example') ON CONFLICT (id) DO NOTHING`, [ADMIN]);
  const tz = middayZone();
  LAGOS = (await one(`UPDATE public.delivery_cities SET active = true, centre_lat = $1, centre_lng = $2, radius_km = 40,
    timezone = $3 WHERE slug = 'lagos' RETURNING id`, [CENTRE.lat, CENTRE.lng, tz])).id;
  await q(`UPDATE public.delivery_operational_settings SET value = 'true' WHERE key = 'waaiio_delivery_enabled'`);
  await q(`INSERT INTO public.delivery_shop_terms (version, body, prohibited_items, owner_ok_ref, published_by, step_up_id)
    VALUES (1, $1, '{Cash,Weapons}', 'Owner chat 2026-12-09 test', $2, $3) ON CONFLICT (version) DO NOTHING`,
  ['Waaiio Delivery shop terms for the M609 test suite. Riders collect only from the confirmed pickup point.', ADMIN, randomUUID()]);
  await q(`DELETE FROM public.delivery_shop_terms WHERE version > 1`);
  await q(`INSERT INTO public.delivery_on_call_admins (city_id, day, admin_user_id, set_by)
    VALUES ($1, (now() AT TIME ZONE $2)::date, $3, $3) ON CONFLICT (city_id, day) DO UPDATE SET admin_user_id = EXCLUDED.admin_user_id`,
  [LAGOS, tz, ADMIN]);
});
afterAll(async () => { await pool?.end(); });

const DEFINERS = ['wdm_payment_guard', 'wdm_payment_bind_quote', 'wdm_record_collected', 'wdm_refund_goods_guard',
  'wdm_request_delivery_refund', 'wdm_claim_delivery_refund', 'wdm_finish_delivery_refund', 'wdm_claim_delivery_refund_notice'];
const HELPERS = ['wdm_split_gateway_fee', 'wdm_ledger_guard', 'wdm_delivery_refund_guard'];
const WRAPPERS = ['svc_wdm_record_collected', 'svc_wdm_request_delivery_refund', 'svc_wdm_claim_delivery_refund',
  'svc_wdm_finish_delivery_refund', 'svc_wdm_claim_delivery_refund_notice'];
/** Definers the INVOKER wrappers call: service_role holds EXECUTE on these (as M604's svc_wdq_*), on no other. */
const WRAPPED = ['wdm_record_collected', 'wdm_request_delivery_refund', 'wdm_claim_delivery_refund', 'wdm_finish_delivery_refund',
  'wdm_claim_delivery_refund_notice'];

describe('catalog', () => {
  it('payments.waaiio_delivery_amount is numeric(12,2), NULL by default, positive and below the amount', async () => {
    const c = await one(`SELECT data_type, numeric_precision, numeric_scale, column_default, is_nullable
      FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payments' AND column_name = 'waaiio_delivery_amount'`);
    expect(c).toEqual({ data_type: 'numeric', numeric_precision: 12, numeric_scale: 2, column_default: null, is_nullable: 'YES' });
    const s = await shop();
    const o = await plainOrder(s.id);
    // The CHECK fires before the guard would: zero, negative, the whole amount.
    for (const d of [0, -1, 5000]) {
      await expect(replica(`INSERT INTO public.payments (business_id, order_id, amount, waaiio_delivery_amount, gateway_reference)
        VALUES ($1, $2, 5000, $3, $4)`, [s.id, o, d, `chk-${randomUUID()}`])).rejects.toThrow(/payments_waaiio_delivery_amount_check/);
    }
  });

  it('the payments triggers, the refunds goods cap and the two table guards exist; nothing else of M609 is a trigger', async () => {
    const t = await q(`SELECT tgrelid::regclass::text AS rel, tgname FROM pg_trigger t WHERE NOT tgisinternal
      AND tgfoid::regproc::text LIKE 'private.wdm\\_%' ORDER BY tgname`);
    expect(t.map(r => `${r.rel}.${r.tgname}`)).toEqual(['payments.payments_waaiio_delivery_guard',
      'payments.payments_waaiio_delivery_quote', 'refunds.refunds_waaiio_delivery_goods_cap',
      'waaiio_delivery_ledger.waaiio_delivery_ledger_guard', 'waaiio_delivery_refunds.waaiio_delivery_refunds_guard']);
  });

  it('the ledger has RLS; anon and authenticated nothing; service_role reads only (AT-17)', async () => {
    const r = await one(`SELECT c.relrowsecurity AS rls,
        has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS anon_any,
        has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS auth_any,
        has_any_column_privilege('authenticated', c.oid, 'SELECT') AS auth_cols,
        has_table_privilege('service_role', c.oid, 'SELECT') AS svc_select,
        has_table_privilege('service_role', c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AS svc_write,
        (SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public' AND tablename = 'waaiio_delivery_ledger') AS policies
      FROM pg_class c WHERE c.oid = 'public.waaiio_delivery_ledger'::regclass`);
    expect(r).toEqual({ rls: true, anon_any: false, auth_any: false, auth_cols: false, svc_select: true, svc_write: false, policies: 0 });
  });

  it('DB-002: definers in private with an empty search_path; helpers INVOKER; only the wrapper is callable, by service_role', async () => {
    const fns = await q(`SELECT p.proname, p.prosecdef, p.proconfig, n.nspname,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_x, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_x,
        has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc_x
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE (n.nspname = 'private' AND p.proname LIKE 'wdm\\_%') OR (n.nspname = 'public' AND p.proname LIKE 'svc\\_wdm\\_%') ORDER BY p.proname`);
    expect(fns.map(f => f.proname).sort()).toEqual([...DEFINERS, ...HELPERS, ...WRAPPERS].sort());
    for (const f of fns) {
      expect({ f: f.proname, anon: f.anon_x, auth: f.auth_x }).toEqual({ f: f.proname, anon: false, auth: false });
      if (DEFINERS.includes(f.proname)) expect({ f: f.proname, d: f.prosecdef, cfg: f.proconfig, s: f.nspname }).toEqual({ f: f.proname, d: true, cfg: ['search_path=""'], s: 'private' });
      if (HELPERS.includes(f.proname)) expect({ f: f.proname, d: f.prosecdef }).toEqual({ f: f.proname, d: false });
      if (WRAPPERS.includes(f.proname)) expect({ f: f.proname, d: f.prosecdef, svc: f.svc_x }).toEqual({ f: f.proname, d: false, svc: true });
      else expect({ f: f.proname, svc: f.svc_x }).toEqual({ f: f.proname, svc: WRAPPED.includes(f.proname) });
    }
  });

  it('the fee-basis check (M376) takes waaiio_delivery_amount as one optional positive number, nothing else new', async () => {
    const s = await shop();
    const o = await plainOrder(s.id);
    await expect(pay({ businessId: s.id, orderId: o, amount: 5000, feeBasis: { ...FEE_BASIS, other_key: 1 } })).rejects.toThrow(/unknown key: other_key/);
    // The validator itself refuses a non-number / non-positive delivery key (the guard is switched off here to isolate it).
    for (const bad of ['"2500"', '0', '-5']) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`ALTER TABLE public.payments DISABLE TRIGGER payments_waaiio_delivery_guard`);
        await expect(c.query(`INSERT INTO public.payments (business_id, order_id, amount, gateway_reference, fee_policy_version,
            transaction_category, fee_basis, provider_init_state)
          VALUES ($1, $2, 5000, $3, 1, 'ordering', $4::jsonb, 'pre_dispatch')`,
        [s.id, o, `vfb-${randomUUID()}`, JSON.stringify({ ...FEE_BASIS }).replace(/}$/, `,"waaiio_delivery_amount":${bad}}`)]))
          .rejects.toThrow(/waaiio_delivery_amount must be a positive number/);
      } finally { await c.query('ROLLBACK'); c.release(); }
    }
  });
});

describe('the payment guard (WD-M1, WD-M3, AT-11, AT-11c)', () => {
  it('AT-11: one payment of goods + delivery on Waaiio\'s own Paystack in NGN is accepted (fee policy v1 and v0)', async () => {
    const s = await shop();
    const a = await deliveryOrder(s.id);
    const p1 = await pay({ businessId: s.id, orderId: a.orderId, amount: a.goods + a.delivery, delivery: a.delivery });
    expect(await one(`SELECT waaiio_delivery_amount, fee_basis->>'waaiio_delivery_amount' AS key FROM public.payments WHERE id = $1`, [p1]))
      .toEqual({ waaiio_delivery_amount: a.delivery, key: String(a.delivery) });
    const b = await deliveryOrder(s.id, 12_345.5);
    await pay({ businessId: s.id, orderId: b.orderId, amount: Math.round((b.goods + b.delivery) * 100) / 100, delivery: b.delivery, v0: true });
  });

  it('AT-13b units: a ₦2,500 quote (250,000 kobo) pins payments.waaiio_delivery_amount = 2500.00', async () => {
    const s = await shop();
    const a = await deliveryOrder(s.id);
    // Force the record's fee to 250,000 kobo (the tariff gives another figure for this distance).
    await replica(`UPDATE public.waaiio_delivery_orders SET fee_minor = 250000, rider_pay_minor = 200000 WHERE order_id = $1`, [a.orderId]);
    await replica(`UPDATE public.delivery_quotes SET fee_minor = 250000, rider_pay_minor = 200000 WHERE id = $1`, [a.quoteId]);
    const p = await pay({ businessId: s.id, orderId: a.orderId, amount: a.goods + 2500, delivery: 2500 });
    expect(Number((await one(`SELECT waaiio_delivery_amount FROM public.payments WHERE id = $1`, [p])).waaiio_delivery_amount)).toBe(2500);
  });

  it('AT-11c: every other route is refused at payment creation (A-split, own gateway, Connect, Stripe, bank transfer, currency)', async () => {
    const s = await shop();
    const forged: Array<Partial<Parameters<typeof pay>[0]>> = [
      { metadata: { provider_split: 'paystack_subaccount' } },
      { metadata: { byo: true, payment_origin: 'byo' } },
      { metadata: { connect: true, payment_origin: 'connect' } },
      { metadata: { payment_origin: 'byo' } },
      { feeBasis: { ...FEE_BASIS, payment_routing: 'byo' } },
      { gateway: 'stripe' },
      { gateway: 'direct', metadata: { _direct_transfer: true } },
      { metadata: { _direct_transfer: true } },
      { currency: 'USD' },
    ];
    for (const f of forged) {
      const a = await deliveryOrder(s.id);
      const feeBasis = f.feeBasis ? { ...f.feeBasis, waaiio_delivery_amount: a.delivery } : undefined;
      await expect(pay({ businessId: s.id, orderId: a.orderId, amount: a.goods + a.delivery, delivery: a.delivery, ...f, feeBasis }),
        JSON.stringify(f)).rejects.toThrow(/wdm_payment_refused: route_not_supported/);
      expect((await one(`SELECT count(*)::int AS n FROM public.payments WHERE order_id = $1`, [a.orderId])).n).toBe(0);
    }
  });

  it('a wrong, missing or forged delivery part, a wrong total, another shop and a fee-basis mismatch are refused', async () => {
    const s = await shop(), other = await shop();
    const a = await deliveryOrder(s.id);
    const total = a.goods + a.delivery;
    await expect(pay({ businessId: s.id, orderId: a.orderId, amount: total })).rejects.toThrow(/delivery_amount_missing/);
    await expect(pay({ businessId: s.id, orderId: a.orderId, amount: total, delivery: a.delivery - 1 })).rejects.toThrow(/delivery_amount_not_quote/);
    await expect(pay({ businessId: s.id, orderId: a.orderId, amount: total + 1, delivery: a.delivery })).rejects.toThrow(/amount_not_goods_plus_delivery/);
    await expect(pay({ businessId: s.id, orderId: a.orderId, amount: a.goods, delivery: a.delivery })).rejects.toThrow(/amount_not_goods_plus_delivery/);
    await expect(pay({ businessId: s.id, orderId: a.orderId, amount: total, delivery: a.delivery,
      feeBasis: { ...FEE_BASIS, waaiio_delivery_amount: a.delivery + 1 } })).rejects.toThrow(/fee_basis_delivery_mismatch/);
    await expect(pay({ businessId: s.id, orderId: a.orderId, amount: total, delivery: a.delivery, feeBasis: FEE_BASIS }))
      .rejects.toThrow(/fee_basis_delivery_mismatch/);
    await expect(pay({ businessId: other.id, orderId: a.orderId, amount: total, delivery: a.delivery })).rejects.toThrow(/other_business/);
    expect((await one(`SELECT count(*)::int AS n FROM public.payments WHERE order_id = $1`, [a.orderId])).n).toBe(0);
  });

  it('no delivery part may be claimed by a payment without a Waaiio Delivery record (plain order, no order, fee-basis key)', async () => {
    const s = await shop();
    const o = await plainOrder(s.id);
    await expect(pay({ businessId: s.id, orderId: o, amount: 7000, delivery: 2000 })).rejects.toThrow(/no_delivery_record/);
    await expect(pay({ businessId: s.id, orderId: null, amount: 7000, delivery: 2000 })).rejects.toThrow(/no_delivery_record/);
    await expect(pay({ businessId: s.id, orderId: o, amount: 7000, feeBasis: { ...FEE_BASIS, waaiio_delivery_amount: 2000 } }))
      .rejects.toThrow(/no_delivery_record/);
    // Every other payment is untouched (AT-31 regression): plain order v1 and v0, no order.
    await pay({ businessId: s.id, orderId: o, amount: 7000 });
    await pay({ businessId: s.id, orderId: await plainOrder(s.id), amount: 7000, v0: true });
    await pay({ businessId: s.id, orderId: null, amount: 7000, v0: true });
  });

  it('the delivery part and its identity are pinned: amount, order, shop, gateway and the part itself never change', async () => {
    const s = await shop();
    const a = await deliveryOrder(s.id);
    const p = await pay({ businessId: s.id, orderId: a.orderId, amount: a.goods + a.delivery, delivery: a.delivery, v0: true });
    for (const [col, val] of [['waaiio_delivery_amount', a.delivery - 100], ['amount', a.goods + a.delivery + 1],
      ['order_id', await plainOrder(s.id)], ['gateway', 'stripe'], ['currency', 'USD']] as const) {
      await expect(q(`UPDATE public.payments SET ${col} = $2 WHERE id = $1`, [p, val]), col).rejects.toThrow(/wdm_payment_refused/);
    }
    await expect(q(`UPDATE public.payments SET waaiio_delivery_amount = NULL WHERE id = $1`, [p])).rejects.toThrow(/delivery_amount_pinned/);
    // Ordinary progress still works.
    await q(`UPDATE public.payments SET provider_init_state = 'dispatched' WHERE id = $1`, [p]);
    // A plain payment cannot gain a delivery part later.
    const plain = await pay({ businessId: s.id, orderId: await plainOrder(s.id), amount: 7000, v0: true });
    await expect(q(`UPDATE public.payments SET waaiio_delivery_amount = 100 WHERE id = $1`, [plain])).rejects.toThrow(/delivery_amount_pinned/);
  });
});

describe('the quote binding (WD-M10, AT-5, AT-16)', () => {
  it('the payment uses the order\'s quote at creation; a second payment for the same order is refused (AT-16)', async () => {
    const s = await shop();
    const a = await deliveryOrder(s.id);
    const p = await pay({ businessId: s.id, orderId: a.orderId, amount: a.goods + a.delivery, delivery: a.delivery });
    expect(await one(`SELECT used_by_payment_id FROM public.delivery_quotes WHERE id = $1`, [a.quoteId])).toEqual({ used_by_payment_id: p });
    await expect(pay({ businessId: s.id, orderId: a.orderId, amount: a.goods + a.delivery, delivery: a.delivery }))
      .rejects.toThrow(/wd_quote_refused: used/);
    expect((await one(`SELECT count(*)::int AS n FROM public.payments WHERE order_id = $1`, [a.orderId])).n).toBe(1);
  });

  it('an expired quote is refused at payment creation; a paid record refuses any new payment (WD-M10)', async () => {
    const s = await shop();
    const a = await deliveryOrder(s.id);
    await replica(`UPDATE public.delivery_quotes SET created_at = created_at - interval '31 minutes', expires_at = expires_at - interval '31 minutes' WHERE id = $1`, [a.quoteId]);
    await expect(pay({ businessId: s.id, orderId: a.orderId, amount: a.goods + a.delivery, delivery: a.delivery }))
      .rejects.toThrow(/wd_quote_refused: expired/);
    const b = await deliveryOrder(s.id);
    const p = await pay({ businessId: s.id, orderId: b.orderId, amount: b.goods + b.delivery, delivery: b.delivery });
    await succeed(p, 100);
    await svc('svc_wdm_record_collected', [p]);
    await expect(pay({ businessId: s.id, orderId: b.orderId, amount: b.goods + b.delivery, delivery: b.delivery }))
      .rejects.toThrow(/delivery_already_paid/);
  });
});

describe('the delivery ledger and the gateway fee split (WD-M5, WD-M6, AT-11b, AT-17)', () => {
  it('AT-11b: the verified provider fee is split exactly by amounts; the ledger keeps the delivery share; the record locks', async () => {
    const s = await shop();
    const a = await deliveryOrder(s.id, 5000);
    const amount = a.goods + a.delivery;
    const p = await pay({ businessId: s.id, orderId: a.orderId, amount, delivery: a.delivery });
    const fee = 187.37;
    await succeed(p, fee);
    const r = await svc('svc_wdm_record_collected', [p]);
    const want = splitGatewayFee(amount, a.delivery, fee);
    expect(r).toEqual({ order_id: a.orderId, payment_id: p, fee_minor: a.feeMinor, goods_amount: a.goods,
      payment_gateway_fee: fee, goods_gateway_fee: want.goods, delivery_gateway_fee: want.delivery });
    expect(r.goods_gateway_fee + r.delivery_gateway_fee).toBeCloseTo(fee, 10);
    expect(Math.round((r.goods_gateway_fee + r.delivery_gateway_fee) * 100)).toBe(Math.round(fee * 100));
    const sql = await one(`SELECT goods_share, delivery_share FROM private.wdm_split_gateway_fee($1, $2, $3)`, [amount, a.delivery, fee]);
    expect(sql).toEqual({ goods_share: want.goods, delivery_share: want.delivery });
    const l = await one(`SELECT order_id, payment_id, business_id, currency, fee_minor, rider_pay_minor, waaiio_share_minor,
        gateway_fee_share_minor, refunded_minor, status FROM public.waaiio_delivery_ledger WHERE order_id = $1`, [a.orderId]);
    const rec = await one(`SELECT rider_pay_minor, status, locked_by_payment_id FROM public.waaiio_delivery_orders WHERE order_id = $1`, [a.orderId]);
    expect(l).toEqual({ order_id: a.orderId, payment_id: p, business_id: s.id, currency: 'NGN', fee_minor: a.feeMinor,
      rider_pay_minor: rec.rider_pay_minor, waaiio_share_minor: a.feeMinor - rec.rider_pay_minor,
      gateway_fee_share_minor: Math.round(want.delivery * 100), refunded_minor: 0, status: 'collected' });
    expect(rec).toMatchObject({ status: 'paid', locked_by_payment_id: p });
    // Replay returns the same row, writes nothing new.
    expect(await svc('svc_wdm_record_collected', [p])).toEqual(r);
    expect((await one(`SELECT count(*)::int AS n FROM public.waaiio_delivery_ledger WHERE order_id = $1`, [a.orderId])).n).toBe(1);
  });

  it('AT-11b edge amounts: the split always adds back to the fee to the kobo (property check against SQL)', async () => {
    const cases: Array<[number, number, number]> = [[1.02, 0.01, 0.03], [2_500.01, 2_500, 100], [1_000_000, 4_250, 2_000],
      [7_777.77, 1_234.56, 0], [100, 99.99, 1.51], [350, 50, 0.01]];
    for (const [amount, delivery, fee] of cases) {
      const sql = await one(`SELECT goods_share, delivery_share FROM private.wdm_split_gateway_fee($1, $2, $3)`, [amount, delivery, fee]);
      const ts = splitGatewayFee(amount, delivery, fee);
      expect({ amount, ...sql }).toEqual({ amount, goods_share: ts.goods, delivery_share: ts.delivery });
      expect(Math.round(sql.goods_share * 100) + Math.round(sql.delivery_share * 100)).toBe(Math.round(fee * 100));
      expect(sql.delivery_share).toBeGreaterThanOrEqual(0);
    }
  });

  it('no provider fee: the ledger keeps no share (NULL) and the goods fee is NULL, never an estimate', async () => {
    const s = await shop();
    const a = await deliveryOrder(s.id);
    const p = await pay({ businessId: s.id, orderId: a.orderId, amount: a.goods + a.delivery, delivery: a.delivery });
    await succeed(p, null);
    const r = await svc('svc_wdm_record_collected', [p]);
    // Without a verified fee (contract version set, fee not supplied) the payment's fee is NULL: no split is invented.
    expect(r).toMatchObject({ payment_gateway_fee: null, goods_gateway_fee: null, delivery_gateway_fee: null });
    expect((await one(`SELECT gateway_fee_share_minor FROM public.waaiio_delivery_ledger WHERE payment_id = $1`, [p])).gateway_fee_share_minor).toBeNull();
  });

  it('legacy fee contract (version NULL): the split uses payments.gateway_fee', async () => {
    const s = await shop();
    const a = await deliveryOrder(s.id);
    const amount = a.goods + a.delivery;
    const p = await pay({ businessId: s.id, orderId: a.orderId, amount, delivery: a.delivery, v0: true });
    await replica(`UPDATE public.payments SET gateway_fee_contract_version = NULL, gateway_fee = 150.25, status = 'success' WHERE id = $1`, [p]);
    const r = await svc('svc_wdm_record_collected', [p]);
    expect(r).toMatchObject({ payment_gateway_fee: 150.25, ...(() => { const w = splitGatewayFee(amount, a.delivery, 150.25); return { goods_gateway_fee: w.goods, delivery_gateway_fee: w.delivery }; })() });
  });

  it('refused: not a delivery payment, not successful, unknown payment, another payment for a recorded order', async () => {
    const s = await shop();
    const plain = await pay({ businessId: s.id, orderId: await plainOrder(s.id), amount: 7000 });
    await expect(svc('svc_wdm_record_collected', [plain])).rejects.toThrow(/not_a_delivery_payment/);
    await expect(svc('svc_wdm_record_collected', [randomUUID()])).rejects.toThrow(/payment_not_found/);
    const a = await deliveryOrder(s.id);
    const p = await pay({ businessId: s.id, orderId: a.orderId, amount: a.goods + a.delivery, delivery: a.delivery });
    await expect(svc('svc_wdm_record_collected', [p])).rejects.toThrow(/payment_not_successful/);
    await succeed(p, 50);
    await svc('svc_wdm_record_collected', [p]);
    // A second payment row for the same order (only reachable around the guard) is refused by the ledger.
    const stray = randomUUID();
    await replica(`INSERT INTO public.payments (id, business_id, order_id, amount, waaiio_delivery_amount, gateway_reference, status)
      VALUES ($1, $2, $3, $4, $5, $6, 'success')`, [stray, s.id, a.orderId, a.goods + a.delivery, a.delivery, `stray-${stray}`]);
    await expect(svc('svc_wdm_record_collected', [stray])).rejects.toThrow(/other_payment/);
  });

  it('the ledger is append-only: no delete, money facts fixed, refunds only move forward', async () => {
    const s = await shop();
    const a = await deliveryOrder(s.id);
    const p = await pay({ businessId: s.id, orderId: a.orderId, amount: a.goods + a.delivery, delivery: a.delivery });
    await succeed(p, 80);
    await svc('svc_wdm_record_collected', [p]);
    await expect(q(`DELETE FROM public.waaiio_delivery_ledger WHERE order_id = $1`, [a.orderId])).rejects.toThrow(/never deleted/);
    for (const set of ['fee_minor = fee_minor + 1', 'rider_pay_minor = 0', 'gateway_fee_share_minor = 0', `business_id = '${randomUUID()}'`,
      'collected_at = now() - interval \'1 day\'']) {
      await expect(q(`UPDATE public.waaiio_delivery_ledger SET ${set} WHERE order_id = $1`, [a.orderId]), set).rejects.toThrow();
    }
    await q(`UPDATE public.waaiio_delivery_ledger SET refunded_minor = 100, status = 'partially_refunded' WHERE order_id = $1`, [a.orderId]);
    await expect(q(`UPDATE public.waaiio_delivery_ledger SET refunded_minor = 50 WHERE order_id = $1`, [a.orderId])).rejects.toThrow(/not edited/);
    await expect(q(`UPDATE public.waaiio_delivery_ledger SET refunded_minor = 0, status = 'collected' WHERE order_id = $1`, [a.orderId])).rejects.toThrow(/not edited/);
    await expect(q(`UPDATE public.waaiio_delivery_ledger SET status = 'refunded' WHERE order_id = $1`, [a.orderId])).rejects.toThrow(/refund_status/);
  });

  it('AT-17: the shop never reads the ledger, and its order revenue counts the goods only', async () => {
    const s = await shop();
    const a = await deliveryOrder(s.id, 9000);
    const p = await pay({ businessId: s.id, orderId: a.orderId, amount: a.goods + a.delivery, delivery: a.delivery });
    await succeed(p, 120);
    await svc('svc_wdm_record_collected', [p]);
    await q(`UPDATE public.orders SET status = 'confirmed' WHERE id = $1`, [a.orderId]);
    await expect(asRole('authenticated', `SELECT * FROM public.waaiio_delivery_ledger`, [], s.owner)).rejects.toThrow(/permission denied/);
    await expect(asRole('anon', `SELECT * FROM public.waaiio_delivery_ledger`)).rejects.toThrow(/permission denied/);
    const [t] = await asRole('authenticated', `SELECT order_revenue::numeric AS r FROM public.get_business_revenue_totals($1)`, [s.id], s.owner);
    expect(Number(t.r)).toBe(9000);
    const tx = await asRole('authenticated', `SELECT amount::numeric AS amount FROM public.get_business_transactions($1, 50, 0) WHERE txn_id = $2`,
      [s.id, a.orderId], s.owner);
    expect(tx.map(r => Number(r.amount))).toEqual([9000]);
  });
});

describe('delivery refunds (X8 = B; WD-M5, WD-M16, NR4; AT-14)', () => {
  const SESSION = 'm609-session';
  const REASON = 'No rider and no courier could take the order';
  async function paidDelivery(fee: number | null = 112.5) {
    const s = await shop();
    const a = await deliveryOrder(s.id);
    const amount = Math.round((a.goods + a.delivery) * 100) / 100;
    const id = await pay({ businessId: s.id, orderId: a.orderId, amount, delivery: a.delivery });
    await succeed(id, fee);
    await svc('svc_wdm_record_collected', [id]);
    // The merchant's fee row (goods only), as recordPlatformFee writes it: the preview counts it as held money.
    await q(`INSERT INTO public.platform_fees (business_id, payment_id, transaction_amount, fee_total, gateway_fee)
      VALUES ($1, $2, $3, $4, 0)`, [s.id, id, a.goods, Math.round(a.goods * 1.5) / 100]);
    return { s, a, id, amount, goods: a.goods, delivery: a.delivery };
  }
  async function stepUp(paymentId: string, amount: number, key: string, reason = REASON) {
    const id = randomUUID();
    await q(`INSERT INTO public.admin_step_up_authorizations (id, admin_user_id, session_id, action_type, target_id, params_hash, verified_at)
      VALUES ($1, $2, $3, 'delivery_refund', $4, $5, now())`,
    [id, ADMIN, SESSION, paymentId, createHash('sha256').update(stableStringify(
      deliveryRefundStepUpParams(Math.round(amount * 100), key, reason)), 'utf8').digest('hex')]);
    return id;
  }
  async function request(paymentId: string, amount: number, key = randomUUID(), reason = REASON) {
    return svc('svc_wdm_request_delivery_refund', [key, paymentId, amount, reason, ADMIN, SESSION, await stepUp(paymentId, amount, key, reason)]);
  }
  async function send(refundId: string, outcome = 'success', providerId: string | null = `rf-${randomUUID()}`) {
    const c = await svc('svc_wdm_claim_delivery_refund', [refundId]);
    expect(c.claimed).toBe(true);
    return svc('svc_wdm_finish_delivery_refund', [refundId, outcome, providerId, outcome === 'success' ? 'processed' : outcome]);
  }
  /** A merchant (goods) refund row as the refund engine's definers insert it (the table owner). */
  async function goodsRefund(p: { id: string; s: { id: string } }, amount: number, status = 'pending') {
    return (await one(`INSERT INTO public.refunds (payment_id, business_id, amount, status, gateway, refund_type, initiated_by_role)
      VALUES ($1, $2, $3, $4, 'paystack', 'partial', 'business') RETURNING id`, [p.id, p.s.id, amount, status])).id;
  }
  const money = (id: string) => one(`SELECT p.status::text AS status, p.refund_amount, p.amount,
      (SELECT count(*)::int FROM public.refunds r WHERE r.payment_id = p.id) AS goods_refunds,
      (SELECT count(*)::int FROM public.payout_adjustments a WHERE a.payment_id = p.id) AS payout_lines,
      (SELECT sum(f.fee_total) FROM public.platform_fees f WHERE f.payment_id = p.id) AS fee_total,
      private.payout_figures(p.business_id, 'NGN', NULL) AS payout_figures
    FROM public.payments p WHERE p.id = $1`, [id]);

  it('catalog: RLS on with no policy, service_role reads only, the step-up action, the 13 restated bodies keep DB-002', async () => {
    const t = await one(`SELECT c.relrowsecurity AS rls, (SELECT count(*)::int FROM pg_policies WHERE tablename = 'waaiio_delivery_refunds') AS policies,
        has_table_privilege('anon', c.oid, 'SELECT') AS anon_r, has_table_privilege('authenticated', c.oid, 'SELECT') AS auth_r,
        has_table_privilege('service_role', c.oid, 'SELECT') AS svc_r,
        has_table_privilege('service_role', c.oid, 'INSERT') OR has_table_privilege('service_role', c.oid, 'UPDATE')
          OR has_table_privilege('service_role', c.oid, 'DELETE') AS svc_w
      FROM pg_class c WHERE c.oid = 'public.waaiio_delivery_refunds'::regclass`);
    expect(t).toEqual({ rls: true, policies: 0, anon_r: false, auth_r: false, svc_r: true, svc_w: false });
    await expect(asRole('service_role', `INSERT INTO public.waaiio_delivery_refunds (request_key) VALUES (gen_random_uuid())`))
      .rejects.toThrow(/permission denied/);
    expect((await one(`SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conname = 'admin_step_up_authorizations_action_type_check'`)).d)
      .toContain("'delivery_refund'");
    const restated = await q(`SELECT p.oid::regprocedure::text AS sig, p.prosecdef, p.proconfig, pg_get_userbyid(p.proowner) AS owner,
        has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_x, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_x
      FROM pg_proc p WHERE p.prosrc LIKE '%-- M609: goods cap (the Waaiio%' OR p.prosrc LIKE '%-- M609: Waaiio Delivery refunds line%'`);
    expect(restated).toHaveLength(13); // + the modern refund accounting (review P2-1)
    for (const f of restated) {
      expect({ sig: f.sig, d: f.prosecdef, cfg: f.proconfig, anon: f.anon_x, auth: f.auth_x })
        .toEqual({ sig: f.sig, d: true, cfg: ['search_path=""'], anon: false, auth: false });
    }
  });

  it('AT-14 (a): a full delivery refund changes no merchant money: payout_figures (owed now, fee total) unchanged; no refund row, refund_amount, payout line or fee; not held back', async () => {
    const p = await paidDelivery();
    const before = await money(p.id);
    const r = await request(p.id, p.delivery);
    expect(r).toMatchObject({ status: 'pending', amount: p.delivery, replay: false });
    // While it is in flight the payment has an active refund (one send at a time on one transaction).
    expect((await one(`SELECT private.payment_has_active_refund($1) AS a`, [p.id])).a).toBe(true);
    expect(await send(r.refund_id)).toEqual({ status: 'success', replay: false });
    expect(await money(p.id)).toEqual(before);
    expect(before).toMatchObject({ status: 'success', refund_amount: 0, goods_refunds: 0, payout_lines: 0 });
    expect(before.payout_figures).toBeTruthy();
    expect((await one(`SELECT private.payment_has_active_refund($1) AS a`, [p.id])).a).toBe(false);
    expect(await one(`SELECT refunded_minor, status FROM public.waaiio_delivery_ledger WHERE payment_id = $1`, [p.id]))
      .toEqual({ refunded_minor: p.a.feeMinor, status: 'refunded' });
    // The merchant's full refund is still the goods (the preview calls it full at the goods amount).
    const pv = await one(`SELECT private.refund_preview($1, $2, $3) AS r`, [p.id, p.s.id, p.goods]);
    expect(pv.r).toMatchObject({ held: true, full: true });
    // AT-14 (e): the order stays paid.
    expect((await one(`SELECT status FROM public.orders WHERE id = $1`, [p.a.orderId])).status).not.toBe('refunded');
    // Admin finance shows it as its own line.
    const fm = (await one(`SELECT private.admin_finance_money(NULL, NULL, 'UTC', $1, NULL) AS r`, [p.s.id])).r;
    expect(fm.waaiio_delivery_refunds).toEqual([{ currency: 'NGN', count: 1, amount: p.a.feeMinor }]);
  });

  it('AT-14 (b) goods first: a full goods refund leaves exactly the delivery part; more than the goods is refused', async () => {
    const p = await paidDelivery();
    await expect(goodsRefund(p, p.goods + 0.01)).rejects.toThrow(/wdm_refund_refused: goods_cap/);
    const g = await goodsRefund(p, p.goods);
    // A goods refund in flight blocks a delivery refund (one send at a time).
    await expect(request(p.id, p.delivery)).rejects.toThrow(/goods_refund_in_flight/);
    await q(`UPDATE public.refunds SET status = 'success', finalized_at = now() WHERE id = $1`, [g]);
    await expect(goodsRefund(p, 0.01)).rejects.toThrow(/goods_cap/);
    const r = await request(p.id, p.delivery);
    expect(await send(r.refund_id)).toMatchObject({ status: 'success' });
    await expect(request(p.id, 0.01)).rejects.toThrow(/over_delivery_part/);
  });

  it('AT-14 (b) delivery first: then the goods refund can be the whole goods part, never a kobo more', async () => {
    const p = await paidDelivery();
    const r = await request(p.id, p.delivery);
    await expect(goodsRefund(p, 1)).rejects.toThrow(/delivery_refund_in_flight/);
    await send(r.refund_id);
    await expect(goodsRefund(p, p.goods + 0.01)).rejects.toThrow(/goods_cap/);
    await goodsRefund(p, p.goods);
  });

  it('AT-14 (b) through the engine: a full goods refund finalized by finalize_refund_execution (modern path) is full: payment refunded, fee row refunded, line = minus the goods share of the provider fee; same whether the delivery refund comes before or after; no 0.01 residue', async () => {
    const results: Record<string, unknown>[] = [];
    for (const deliveryFirst of [false, true]) {
      const p = await paidDelivery();
      // The fee row as recordPlatformFee writes it for a delivery payment: the goods share of the provider fee.
      const split = await one(`SELECT goods FROM private.wdm_split_gateway_fee($1, $2, 112.5) AS t(goods, delivery)`, [p.amount, p.delivery]);
      await q(`UPDATE public.platform_fees SET gateway_fee = $2 WHERE payment_id = $1`, [p.id, split.goods]);
      // Not enrolled in the legacy hold: the engine takes the modern accounting.
      expect(await one(`SELECT count(*)::int AS n FROM public.legacy_refund_accounting_membership WHERE payment_id = $1`, [p.id])).toEqual({ n: 0 });
      if (deliveryFirst) await send((await request(p.id, p.delivery)).refund_id);
      const g = await goodsRefund(p, p.goods, 'provider_success_unfinalized');
      expect(await one(`SELECT public.finalize_refund_execution($1) AS r`, [g])).toEqual({ r: { finalized: true, fully_refunded: true } });
      if (!deliveryFirst) await send((await request(p.id, p.delivery)).refund_id);
      const out = await one(`SELECT p.status::text AS status, p.refund_amount::numeric = $2::numeric AS refund_is_goods,
          (SELECT f.fee_total FROM public.platform_fees f WHERE f.payment_id = p.id) AS fee_total,
          (SELECT f.refunded_at IS NOT NULL FROM public.platform_fees f WHERE f.payment_id = p.id) AS fee_refunded,
          (SELECT sum(a.amount) FROM public.payout_adjustments a WHERE a.payment_id = p.id) AS line,
          (SELECT r.status FROM public.refunds r WHERE r.id = $3) AS goods_refund,
          (SELECT l.status FROM public.waaiio_delivery_ledger l WHERE l.payment_id = p.id) AS ledger
        FROM public.payments p WHERE p.id = $1`, [p.id, p.goods, g]);
      // Exactly zero fee and exactly minus the goods' provider fee: no 0.01 left over either way.
      expect(out).toEqual({ status: 'refunded', refund_is_goods: true, fee_total: 0, fee_refunded: true,
        line: -Number(split.goods), goods_refund: 'success', ledger: 'refunded' });
      results.push(out);
    }
    expect(results[1]).toEqual(results[0]);
  });

  it('review P3s: no quote bound and no delivery payment while the platform switch is off; a delivery payment never moves off route B1; a goods refund cannot grow or revive while a delivery refund is in flight', async () => {
    // P3-2: the switch is read at payment creation.
    const s0 = await shop();
    const a0 = await deliveryOrder(s0.id);
    // A quote made while the switch was on, for an order not yet bound.
    const ph = phone();
    const q1 = await svc('svc_wdq_create_quote', [s0.id, randomUUID(), ph, 'pin', DROP.lat, DROP.lng,
      '5 Bode Thomas Street, Surulere, Lagos, Nigeria', 'Surulere', null, 4200, 5000 * 100]);
    const o1 = await plainOrder(s0.id, 5000, `+${ph}`);
    await q(`UPDATE public.delivery_operational_settings SET value = 'false' WHERE key = 'waaiio_delivery_enabled'`);
    try {
      await expect(pay({ businessId: s0.id, orderId: a0.orderId, amount: a0.goods + a0.delivery, delivery: a0.delivery }))
        .rejects.toThrow(/wdm_payment_refused: platform_off/);
      // ...and no quote is bound to an order (M604's attach, restated).
      await expect(svc('svc_wdq_attach_quote', [q1.quote_id, o1, s0.id])).rejects.toThrow(/wd_attach_refused: platform_off/);
    } finally {
      await q(`UPDATE public.delivery_operational_settings SET value = 'true' WHERE key = 'waaiio_delivery_enabled'`);
    }
    // P3-5: the route keys are checked again on every update of a delivery payment.
    const p = await paidDelivery();
    for (const patch of [`metadata = coalesce(metadata, '{}'::jsonb) || '{"provider_split":"ACCT_x"}'`,
      `metadata = coalesce(metadata, '{}'::jsonb) || '{"byo":"true"}'`, `metadata = coalesce(metadata, '{}'::jsonb) || '{"payment_origin":"merchant"}'`,
      `fee_basis = fee_basis || '{"payment_routing":"merchant"}'`]) {
      await expect(q(`UPDATE public.payments SET ${patch} WHERE id = $1`, [p.id])).rejects.toThrow(/route_not_supported/);
    }
    await q(`UPDATE public.payments SET metadata = coalesce(metadata, '{}'::jsonb) || '{"note":"ok"}' WHERE id = $1`, [p.id]);
    // P3-6: while a delivery refund is in flight a goods refund cannot grow, revive or move here; its own steps still run.
    const live = await goodsRefund(p, 10, 'pending');
    const dead = await goodsRefund(p, 10, 'failed');
    await q(`UPDATE public.refunds SET status = 'success' WHERE id = $1`, [live]);
    const r = await request(p.id, p.delivery);
    await expect(q(`UPDATE public.refunds SET amount = 20 WHERE id = $1`, [live])).rejects.toThrow(/delivery_refund_in_flight/);
    await expect(q(`UPDATE public.refunds SET status = 'pending' WHERE id = $1`, [dead])).rejects.toThrow(/delivery_refund_in_flight/);
    await send(r.refund_id);
    await q(`UPDATE public.refunds SET status = 'pending' WHERE id = $1`, [dead]);
  });

  it('the combined cap counts provider refunds not yet recorded (outside refund events) and partial delivery refunds', async () => {
    const p = await paidDelivery();
    await goodsRefund(p, p.goods - 1, 'success');
    await q(`INSERT INTO public.outside_refund_events (gateway, provider_refund_id, payment_id, business_id, currency, amount, taxed, state)
      VALUES ('paystack', $1, $2, $3, 'NGN', 2, false, 'reported')`, [`out-${randomUUID()}`, p.id, p.s.id]);
    // goods (amount - delivery - 1) + outside 2 + delivery = amount + 1: refused; one naira less fits.
    await expect(request(p.id, p.delivery)).rejects.toThrow(/over_payment/);
    const r = await request(p.id, p.delivery - 1);
    await send(r.refund_id);
    expect((await one(`SELECT refunded_minor, status FROM public.waaiio_delivery_ledger WHERE payment_id = $1`, [p.id])))
      .toEqual({ refunded_minor: p.a.feeMinor - 100, status: 'partially_refunded' });
  });

  it('review A-P2-2 tie-out: admin finance gross − refunds − delivery refunds − fees reconciles (totals and months); all refunded nets to zero', async () => {
    const p = await paidDelivery();
    const net = (r: { gross: number; refunds: number; delivery_refunds: number; fees: number }) =>
      Number(r.gross) - Number(r.refunds) - Number(r.delivery_refunds) - Number(r.fees);
    const fin = async () => (await one(`SELECT private.admin_finance_money(NULL, NULL, 'UTC', $1, NULL) AS r`, [p.s.id])).r;
    const before = await fin();
    const t0 = before.currencies.find((c: { currency: string }) => c.currency === 'NGN');
    expect(t0).toMatchObject({ gross: Math.round(p.amount * 100), refunds: 0, delivery_refunds: 0 });
    // The goods refunded through the engine (fee row refunded, so its fee leaves), then the delivery part.
    const g = await goodsRefund(p, p.goods, 'provider_success_unfinalized');
    await q(`SELECT public.finalize_refund_execution($1)`, [g]);
    await send((await request(p.id, p.delivery)).refund_id);
    const after = await fin();
    const t1 = after.currencies.find((c: { currency: string }) => c.currency === 'NGN');
    expect(t1).toMatchObject({ gross: Math.round(p.amount * 100), refunds: Math.round(p.goods * 100),
      delivery_refunds: p.a.feeMinor, fees: 0 });
    // Everything given back: the net is exactly zero, kobo for kobo; without the delivery column it would be overstated.
    expect(net(t1)).toBe(0);
    expect(Number(t1.gross) - Number(t1.refunds) - Number(t1.fees)).toBe(p.a.feeMinor);
    const months = after.months.filter((m: { currency: string }) => m.currency === 'NGN');
    expect(months.reduce((s: number, m: Parameters<typeof net>[0]) => s + net(m), 0)).toBe(0);
    expect(months.reduce((s: number, m: { delivery_refunds: number }) => s + Number(m.delivery_refunds), 0)).toBe(p.a.feeMinor);
  });

  it('review A-P2-1: after a finished delivery refund, a goods refund counts unrecorded provider refunds too: goods + delivery + outside never pass the payment', async () => {
    const p = await paidDelivery();
    await send((await request(p.id, p.delivery)).refund_id);
    await q(`INSERT INTO public.outside_refund_events (gateway, provider_refund_id, payment_id, business_id, currency, amount, taxed, state)
      VALUES ('paystack', $1, $2, $3, 'NGN', 2, false, 'reported')`, [`out-${randomUUID()}`, p.id, p.s.id]);
    // The whole goods part fits the goods cap, but delivery (done) + outside 2 + goods = amount + 2: refused.
    await expect(goodsRefund(p, p.goods)).rejects.toThrow(/wdm_refund_refused: over_payment/);
    await expect(goodsRefund(p, p.goods - 1.99)).rejects.toThrow(/over_payment/);
    // A deferred event counts the same; growing an accepted row past the payment is refused too.
    const g = await goodsRefund(p, p.goods - 2);
    await expect(q(`UPDATE public.refunds SET amount = amount + 0.01 WHERE id = $1`, [g])).rejects.toThrow(/over_payment/);
    // Its ordinary status steps still run.
    await q(`UPDATE public.refunds SET status = 'provider_pending' WHERE id = $1`, [g]);
    expect(await one(`SELECT (SELECT sum(amount) FROM public.refunds WHERE payment_id = $1)
      + (SELECT sum(amount) FROM public.waaiio_delivery_refunds WHERE payment_id = $1) + 2 AS total, $2::numeric AS amount`, [p.id, p.amount]))
      .toEqual({ total: p.amount, amount: p.amount });
  });

  it('AT-14 (c) race: a goods refund and a delivery refund at the same moment take one lock; the total never passes the payment', async () => {
    for (const goodsFirst of [true, false]) {
      const p = await paidDelivery();
      // An unrecorded provider refund of 1 naira: goods + delivery + 1 > amount, so exactly one of the two may win.
      await q(`INSERT INTO public.outside_refund_events (gateway, provider_refund_id, payment_id, business_id, currency, amount, taxed, state)
        VALUES ('paystack', $1, $2, $3, 'NGN', 1, false, 'deferred')`, [`race-${randomUUID()}`, p.id, p.s.id]);
      const key = randomUUID();
      const step = await stepUp(p.id, p.delivery, key);
      const c1 = await pool.connect(), c2 = await pool.connect();
      try {
        await c1.query('BEGIN'); await c2.query('BEGIN');
        const goods = (c: pg.PoolClient) => c.query(`INSERT INTO public.refunds (payment_id, business_id, amount, status, gateway, refund_type,
            initiated_by_role) VALUES ($1, $2, $3, 'merchant_obligation', 'paystack', 'full', 'business')`, [p.id, p.s.id, p.goods]);
        const delivery = (c: pg.PoolClient) => c.query(`SELECT public.svc_wdm_request_delivery_refund($1, $2, $3, $4, $5, $6, $7)`,
          [key, p.id, p.delivery, REASON, ADMIN, SESSION, step]);
        const [first, second] = goodsFirst ? [goods, delivery] : [delivery, goods];
        await first(c1);
        const late = second(c2).then(() => 'ok', (e: Error) => e.message);
        // The second waits on the payment-row lock held by the first.
        await new Promise(res => setTimeout(res, 300));
        const waiting = await one(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`);
        expect(waiting.n).toBeGreaterThanOrEqual(1);
        await c1.query('COMMIT');
        const msg = await late;
        await c2.query(msg === 'ok' ? 'COMMIT' : 'ROLLBACK');
        // Goods second: refused by the combined cap (goods + delivery in flight + the outside refund pass the payment).
        expect(msg).toMatch(/over_payment/);
      } finally { c1.release(); c2.release(); }
      const total = await one(`SELECT (SELECT COALESCE(sum(amount), 0) FROM public.refunds WHERE payment_id = $1)
          + (SELECT COALESCE(sum(amount), 0) FROM public.waaiio_delivery_refunds WHERE payment_id = $1) + 1 AS t, $2::numeric AS amount`, [p.id, p.amount]);
      expect(total.t).toBeLessThanOrEqual(total.amount);
    }
  });

  it('AT-14 (d) double click: the same request key gives the same refund and consumes one step-up; a changed amount is refused', async () => {
    const p = await paidDelivery();
    const key = randomUUID();
    const step = await stepUp(p.id, p.delivery, key);
    const args = [key, p.id, p.delivery, REASON, ADMIN, SESSION, step];
    const [a, b] = await Promise.all([svc('svc_wdm_request_delivery_refund', args), svc('svc_wdm_request_delivery_refund', args)]
      .map(x => x.catch((e: Error) => ({ error: e.message }))));
    // Both clicks get the same refund: the second waits on the payment lock and replays.
    expect([a, b].map((x: any) => x.refund_id)).toEqual([expect.any(String), expect.any(String)]);
    expect((a as any).refund_id).toBe((b as any).refund_id);
    expect([(a as any).replay, (b as any).replay].sort()).toEqual([false, true]);
    const ok = [a] as any[];
    const again = await svc('svc_wdm_request_delivery_refund', args);
    expect(again).toMatchObject({ refund_id: ok[0].refund_id, replay: true });
    await expect(svc('svc_wdm_request_delivery_refund', [key, p.id, p.delivery - 1, REASON, ADMIN, SESSION, step]))
      .rejects.toThrow(/request_key_reused/);
    expect((await one(`SELECT count(*)::int AS n FROM public.waaiio_delivery_refunds WHERE payment_id = $1`, [p.id])).n).toBe(1);
    // A step-up for another amount or payment never fits.
    const other = await paidDelivery();
    const k2 = randomUUID();
    const wrong = await stepUp(other.id, other.delivery - 1, k2);
    await expect(svc('svc_wdm_request_delivery_refund', [k2, other.id, other.delivery, REASON, ADMIN, SESSION, wrong]))
      .rejects.toThrow(/step_up_invalid/);
  });

  it('only Waaiio-held B1 payments with a collected delivery part; nothing else is refunded this way', async () => {
    const s = await shop();
    const o = await plainOrder(s.id);
    const plain = await pay({ businessId: s.id, orderId: o, amount: 5000 });
    await succeed(plain, 75);
    await expect(request(plain, 10)).rejects.toThrow(/not_a_delivery_payment/);
    const notPaid = await deliveryOrder(s.id);
    const np = await pay({ businessId: s.id, orderId: notPaid.orderId, amount: notPaid.goods + notPaid.delivery, delivery: notPaid.delivery });
    await expect(request(np, 1)).rejects.toThrow(/payment_not_successful/);
    const p = await paidDelivery();
    for (const meta of [{ provider_split: { subaccount: 'ACCT_x' } }, { byo: true }, { connect: true }, { payment_origin: 'merchant' }]) {
      await replica(`UPDATE public.payments SET metadata = metadata || $2::jsonb WHERE id = $1`, [p.id, JSON.stringify(meta)]);
      await expect(request(p.id, 1)).rejects.toThrow(/route_not_supported/);
      await replica(`UPDATE public.payments SET metadata = $2::jsonb WHERE id = $1`, [p.id, JSON.stringify({ payment_origin: 'platform' })]);
    }
    await expect(request(p.id, 0)).rejects.toThrow(/invalid/);
    await expect(request(p.id, 1.234)).rejects.toThrow(/invalid/);
    await expect(request(p.id, 1, randomUUID(), 'no')).rejects.toThrow(/invalid/);
  });

  it('lifecycle: claimed once, finished once, provider id fixed; facts and history never edited or deleted', async () => {
    const p = await paidDelivery();
    const r = await request(p.id, 100);
    const rf1 = `rf1-${randomUUID()}`, rf2 = `rf2-${randomUUID()}`;
    await expect(svc('svc_wdm_finish_delivery_refund', [r.refund_id, 'success', 'x', 'processed'])).rejects.toThrow(/not_dispatched/);
    expect(await svc('svc_wdm_claim_delivery_refund', [r.refund_id])).toMatchObject({ claimed: true, amount: 100, gateway: 'paystack' });
    expect(await svc('svc_wdm_claim_delivery_refund', [r.refund_id])).toMatchObject({ claimed: false, reason: 'not_pending' });
    expect(await svc('svc_wdm_finish_delivery_refund', [r.refund_id, 'provider_pending', rf1, 'pending'])).toEqual({ status: 'provider_pending', replay: false });
    await expect(svc('svc_wdm_finish_delivery_refund', [r.refund_id, 'success', rf2, 'processed'])).rejects.toThrow(/provider_id_mismatch/);
    expect(await svc('svc_wdm_finish_delivery_refund', [r.refund_id, 'success', rf1, 'processed'])).toEqual({ status: 'success', replay: false });
    expect(await svc('svc_wdm_finish_delivery_refund', [r.refund_id, 'success', rf1, 'processed'])).toEqual({ status: 'success', replay: true });
    await expect(svc('svc_wdm_finish_delivery_refund', [r.refund_id, 'failed', rf1, 'failed'])).rejects.toThrow(/already_success/);
    await expect(q(`UPDATE public.waaiio_delivery_refunds SET amount = 1 WHERE id = $1`, [r.refund_id])).rejects.toThrow(/not edited/);
    await expect(q(`UPDATE public.waaiio_delivery_refunds SET status = 'failed' WHERE id = $1`, [r.refund_id])).rejects.toThrow(/not edited/);
    await expect(q(`DELETE FROM public.waaiio_delivery_refunds WHERE id = $1`, [r.refund_id])).rejects.toThrow(/never deleted/);
    // The customer notice (W-D30) and the copy to Waaiio are claimed once.
    expect(await svc('svc_wdm_claim_delivery_refund_notice', [r.refund_id])).toMatchObject({ claimed: true, amount: 100,
      customer_phone: expect.stringMatching(/^\+234/) });
    expect(await svc('svc_wdm_claim_delivery_refund_notice', [r.refund_id])).toEqual({ claimed: false });
    // A failed refund frees the payment for another try.
    const f = await request(p.id, 50);
    expect(await send(f.refund_id, 'failed', null)).toEqual({ status: 'failed', replay: false });
    expect((await one(`SELECT private.payment_has_active_refund($1) AS a`, [p.id])).a).toBe(false);
    expect(await svc('svc_wdm_claim_delivery_refund_notice', [f.refund_id])).toEqual({ claimed: false });
  });

  it('the provider\'s refund event for a delivery refund is Waaiio\'s own: never reported to the shop, closed if stored early', async () => {
    const p = await paidDelivery();
    const r = await request(p.id, 200);
    await svc('svc_wdm_claim_delivery_refund', [r.refund_id]);
    // The webhook arrives before the id is saved: stored as an unmatched provider refund (deferred).
    const early = `early-${randomUUID()}`;
    await q(`INSERT INTO public.outside_refund_events (gateway, provider_refund_id, payment_id, business_id, currency, amount, taxed, state)
      VALUES ('paystack', $1, $2, $3, 'NGN', 200, false, 'deferred')`, [early, p.id, p.s.id]);
    await svc('svc_wdm_finish_delivery_refund', [r.refund_id, 'success', early, 'processed']);
    expect(await one(`SELECT state, close_reason FROM public.outside_refund_events WHERE provider_refund_id = $1`, [early]))
      .toEqual({ state: 'closed', close_reason: 'waaiio_delivery_refund' });
    // Reported after the id is saved: recognised, no event.
    const r2 = await request(p.id, 300);
    const late = `late-${randomUUID()}`;
    await send(r2.refund_id, 'success', late);
    const rep = (await one(`SELECT private.report_outside_refund('paystack', $1, $2, 300) AS r`, [late, p.id])).r;
    expect(rep).toMatchObject({ state: 'waaiio_delivery', replay: false });
    expect((await one(`SELECT count(*)::int AS n FROM public.outside_refund_events WHERE provider_refund_id = $1`, [late])).n).toBe(0);
  });
});

describe('rollback and re-run (Release Gate V2 §2)', () => {
  it('review A-P3-1: M609 refuses a changed fee-basis check or step-up action list (neither the earlier text nor its own)', async () => {
    const tries = [
      `DO $d$ BEGIN EXECUTE replace(pg_get_functiondef('public.validate_fee_basis()'::regprocedure), 'M609 WD-M1', 'changed elsewhere'); END $d$`,
      `ALTER TABLE public.admin_step_up_authorizations DROP CONSTRAINT admin_step_up_authorizations_action_type_check;
       ALTER TABLE public.admin_step_up_authorizations ADD CONSTRAINT admin_step_up_authorizations_action_type_check
         CHECK (action_type IN ('refund', 'delivery_refund')) NOT VALID`,
    ];
    for (const [i, change] of tries.entries()) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(change);
        const err = await c.query(MIGRATION).then(() => '', (e: Error) => e.message);
        expect(err).toContain(i === 0 ? 'M609: public.validate_fee_basis() source drift' : 'admin_step_up_authorizations_action_type_check drift');
      } finally { await c.query('ROLLBACK').catch(() => undefined); c.release(); }
    }
    // Nothing was kept: both are M609's again.
    expect(await one(`SELECT (SELECT prosrc LIKE '%M609 WD-M1%' FROM pg_proc WHERE oid = 'public.validate_fee_basis()'::regprocedure) AS fee,
      (SELECT pg_get_constraintdef(oid) LIKE '%delivery_refund%' FROM pg_constraint WHERE conname = 'admin_step_up_authorizations_action_type_check') AS step`))
      .toEqual({ fee: true, step: true });
  });

  it('the rollback removes exactly what M609 adds; M609 re-applies; a second run changes nothing', async () => {
    const strip = (f: string) => read(f).replace(/^(BEGIN|COMMIT);$/gm, '');
    const shape = `SELECT
      (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE (n.nspname = 'private' AND p.proname LIKE 'wdm\\_%') OR (n.nspname = 'public' AND p.proname LIKE 'svc\\_wdm\\_%'))::int AS fns,
      (SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('waaiio_delivery_ledger', 'waaiio_delivery_refunds'))::int AS tables,
      (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgname IN ('payments_waaiio_delivery_guard',
        'payments_waaiio_delivery_quote', 'waaiio_delivery_ledger_guard', 'waaiio_delivery_refunds_guard',
        'refunds_waaiio_delivery_goods_cap'))::int AS triggers,
      (SELECT count(*) FROM pg_proc WHERE prosrc LIKE '%-- M609: %')::int AS restated,
      (SELECT pg_get_constraintdef(oid) LIKE '%delivery_refund''%' FROM pg_constraint
        WHERE conname = 'admin_step_up_authorizations_action_type_check') AS step_up,
      (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'payments'
        AND column_name = 'waaiio_delivery_amount')::int AS cols,
      (SELECT pg_get_functiondef('public.validate_fee_basis()'::regprocedure) LIKE '%waaiio_delivery_amount%') AS fee_key,
      (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'private' AND p.proname LIKE 'wdq\\_%')::int AS m604_fns`;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const [live] = (await c.query(shape)).rows;
      // 13 restated refund/finance bodies + M604's quote binding + validate_fee_basis + the goods-cap trigger function carry the marker.
      expect(live).toMatchObject({ fns: 16, tables: 2, triggers: 5, restated: 16, step_up: true, cols: 1, fee_key: true });
      // The rollback refuses while a 'delivery_refund' step-up row exists (its header): the reviewed decision removes them first.
      await expect(c.query(`SAVEPOINT rb; ${strip('docs/ops/609-waaiio-delivery-money-rollback.sql')}`))
        .rejects.toThrow(/admin_step_up_authorizations_action_type_check/);
      await c.query('ROLLBACK TO SAVEPOINT rb');
      await c.query(`DELETE FROM public.admin_step_up_authorizations WHERE action_type = 'delivery_refund'`);
      await c.query(strip('docs/ops/609-waaiio-delivery-money-rollback.sql'));
      expect((await c.query(shape)).rows[0]).toEqual({ fns: 0, tables: 0, triggers: 0, restated: 0, step_up: false, cols: 0,
        fee_key: false, m604_fns: live.m604_fns });
      await c.query(strip('supabase/migrations/609_waaiio_delivery_money.sql'));
      expect((await c.query(shape)).rows[0]).toEqual(live);
      await c.query(strip('supabase/migrations/609_waaiio_delivery_money.sql'));
      expect((await c.query(shape)).rows[0]).toEqual(live);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
