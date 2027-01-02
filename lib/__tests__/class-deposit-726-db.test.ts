/**
 * M726 class deposit per spot — real PostgreSQL tests (#1792 r5, Owner-approved 2027-01-01).
 *
 * Runs against the full migration history (CI oracle database). Proves the DB rows of the r5 acceptance ledger:
 * - S2: create_class_atomic stores the deposit; NULL -> 0; 'invalid_deposit' below 0 or above the price; a call
 *   without the argument still works; one signature, SECURITY DEFINER, search_path=public, owner postgres,
 *   EXECUTE for service_role only.
 * - S7 (server): private.scheduling_604_quote — a class deposit is deposit x spots, capped at (price - discount) x
 *   spots for a fixed price, uncapped when the price varies; non-class, a null is_class, source 'public', 'free'
 *   and package bookings unchanged; attributes, owner and grants as M531.
 * - book_slot_authoritative_604 commits a 3-spot class booking at the per-spot deposit and refuses the per-booking
 *   amount (terms_changed, no booking row); a manual 3-spot class booking commits with deposit 0 (F11).
 * - Rollback: the exact M325 function and M531 quote body are back with their attributes and grants; re-applying
 *   M726 gives the M726 catalog again.
 *
 * FAILS, never skips, without a database:
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_test npx vitest run lib/__tests__/class-deposit-726-db.test.ts
 */
import { execSync } from 'child_process';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (!dbUrl) throw new Error('TEST_DATABASE_URL is required for the M726 class deposit tests');

const ROOT = join(__dirname, '..', '..');
const M726 = join(ROOT, 'supabase/migrations/726_class_deposit_per_spot.sql');
const ROLLBACK = join(ROOT, 'docs/ops/726-class-deposit-per-spot-rollback.sql');
const M325 = readFileSync(join(ROOT, 'supabase/migrations/325_production_drift_reconciliation.sql'), 'utf-8');
const M531 = readFileSync(join(ROOT, 'supabase/migrations/531_merchant_tax_purchase_authority.sql'), 'utf-8');

function psqlFile(file: string): void {
  execSync(`psql "${dbUrl}" -tAXq -v ON_ERROR_STOP=1 -f "${file}"`, { encoding: 'utf-8', timeout: 60000, stdio: 'pipe' });
}
/** The function body as PostgreSQL stores it (prosrc): the text between the dollar-quote delimiters. */
function body(src: string, header: string, quote: string): string {
  const start = src.indexOf(header);
  const open = src.indexOf(`AS ${quote}`, start) + `AS ${quote}`.length;
  return src.slice(open, src.indexOf(quote, open));
}
const M325_CLASS_BODY = body(M325, 'CREATE OR REPLACE FUNCTION create_class_atomic(', '$$');
const M531_QUOTE_BODY = body(M531, 'CREATE OR REPLACE FUNCTION private.scheduling_604_quote(', '$function$');

const run = randomUUID().slice(0, 8);
const OWNER = randomUUID();
const BIZ = randomUUID();
const digits = run.replace(/\D/g, '').padEnd(8, '7').slice(0, 8);
let pool: pg.Pool;

/** Runs fn in a transaction that is always rolled back, so every test starts from the same rows. */
async function inTx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    return await fn(c);
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}
async function asRole<T>(c: pg.PoolClient, role: string, sql: string, params: unknown[] = []): Promise<T> {
  await c.query(`SET LOCAL ROLE ${role}`);
  // On an error the transaction is aborted: the caller rolls back to a savepoint, which also restores the role.
  const row = (await c.query(sql, params)).rows[0] as T;
  await c.query('SET LOCAL ROLE postgres');
  return row;
}
async function makeService(c: pg.PoolClient, o: { price?: number; deposit?: number; isClass?: boolean | null; variable?: boolean }) {
  const id = randomUUID();
  await c.query(`INSERT INTO services (id, business_id, name, price, deposit_amount, is_class, price_is_variable, is_active, max_capacity, duration_minutes)
    VALUES ($1, $2, $3, $4, $5, $6, $7, true, 10, 60)`, [id, BIZ, `S-${id.slice(0, 6)}`, o.price ?? 1000, o.deposit ?? 500, o.isClass === undefined ? true : o.isClass, o.variable ?? false]);
  return id;
}
async function quoteDue(c: pg.PoolClient, service: string, party: number, expected: Record<string, unknown>) {
  const r = await c.query(`SELECT private.scheduling_604_quote($1, $2, NULL, $3, '[]'::jsonb, NULL, $4::jsonb) AS q`,
    [BIZ, service, party, JSON.stringify({ discount: 0, country: 'NG', ...expected })]);
  return Number(r.rows[0].q.deposit);
}
async function setMode(c: pg.PoolClient, mode: string) {
  await c.query(`UPDATE businesses SET metadata = jsonb_build_object('prepay_mode', $2::text) WHERE id = $1`, [BIZ, mode]);
}
async function classSession(c: pg.PoolClient, service: string) {
  const id = randomUUID();
  await c.query(`INSERT INTO class_sessions (id, business_id, service_id, date, start_time, end_time, capacity) VALUES ($1, $2, $3, '2027-12-01', '10:00', '11:00', 10)`, [id, BIZ, service]);
  return id;
}
const phone = (n: number) => `+2348${String(n).padStart(2, '0')}${digits.slice(0, 7)}`;
async function bookSlot(c: pg.PoolClient, service: string, session: string, deposit: number, total: number, expected: Record<string, unknown>, n: number) {
  return asRole<{ r: Record<string, unknown> }>(c, 'service_role', `SELECT to_jsonb(r) AS r FROM public.book_slot_authoritative_604(
    p_class_session_id => $3, p_business_id => $1, p_user_id => $2, p_service_id => $4, p_staff_id => NULL, p_date => '2027-12-01', p_time => '10:00',
    p_party_size => 3, p_max_capacity => 10, p_flow_type => 'scheduling', p_deposit_amount => $5, p_deposit_status => 'pending', p_status => 'pending',
    p_guest_name => 'Guest', p_guest_phone => $7, p_guest_email => NULL, p_special_requests => NULL, p_venue_address => NULL, p_end_date => NULL,
    p_addons_snapshot => NULL, p_promo_code_id => NULL, p_total_amount => $6, p_staff_name => NULL, p_expected_terms => $8::jsonb) r`,
    [BIZ, OWNER, session, service, deposit, total, phone(n), JSON.stringify({ discount: 0, country: 'NG', ...expected })]);
}
async function functionState(c: pg.PoolClient, signature: string) {
  return (await c.query(`SELECT p.prosecdef, p.proconfig, p.proowner::regrole::text AS owner, p.prosrc, pg_get_function_arguments(p.oid) AS args,
      has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role,
      EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS public
    FROM pg_proc p WHERE p.oid = to_regprocedure($1)`, [signature])).rows[0];
}
const CCA12 = 'public.create_class_atomic(uuid,text,integer,integer,integer,text,time,uuid,uuid,integer,text,integer)';
const CCA11 = 'public.create_class_atomic(uuid,text,integer,integer,integer,text,time,uuid,uuid,integer,text)';
const QUOTE = 'private.scheduling_604_quote(uuid,uuid,uuid,integer,jsonb,uuid,jsonb,boolean)';

describe('M726 class deposit per spot (real PostgreSQL)', () => {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: dbUrl, max: 3 });
    const c = await pool.connect();
    try {
      await c.query('SET ROLE postgres');
      await c.query(`INSERT INTO auth.users (id, email) VALUES ($1, $2)`, [OWNER, `c726-${run}@example.test`]);
      await c.query(`INSERT INTO businesses (id, name, slug, address, city, neighborhood, phone, country_code, owner_id, status, metadata)
        VALUES ($1, 'C726', $2, '1 Test', 'Lagos', 'VI', $3, 'NG', $4, 'active', '{"prepay_mode":"deposit_only"}')`, [BIZ, `c726-${run}`, phone(0), OWNER]);
    } finally { c.release(); }
  }, 60000);
  afterAll(async () => { await pool?.end(); });

  describe('S2 create_class_atomic', () => {
    const create = (c: pg.PoolClient, args: string, params: unknown[]) =>
      asRole<{ r: { success: boolean; reason?: string; service_id?: string } }>(c, 'service_role', `SELECT public.create_class_atomic(${args}) AS r`, params);
    const stored = async (c: pg.PoolClient, id: string) => (await c.query('SELECT price, deposit_amount, is_class FROM services WHERE id = $1', [id])).rows[0];

    it('stores the deposit per spot', async () => inTx(async c => {
      const { r } = await create(c, `p_business_id => $1, p_name => 'Yoga', p_price => 1000, p_deposit_amount => 500`, [BIZ]);
      expect(r.success).toBe(true);
      expect(await stored(c, r.service_id!)).toEqual({ price: 1000, deposit_amount: 500, is_class: true });
    }));

    it('NULL means 0', async () => inTx(async c => {
      const { r } = await create(c, `p_business_id => $1, p_name => 'Yoga', p_price => 1000, p_deposit_amount => NULL`, [BIZ]);
      expect((await stored(c, r.service_id!)).deposit_amount).toBe(0);
    }));

    it('a call without the argument (the app before #1792) still works, deposit 0', async () => inTx(async c => {
      const { r } = await create(c, `$1::uuid, 'Old', 1000, 60, 10`, [BIZ]);
      expect(r.success).toBe(true);
      expect((await stored(c, r.service_id!)).deposit_amount).toBe(0);
    }));

    it.each([[-1], [1001]])("deposit %p -> 'invalid_deposit', no class created", async (deposit) => inTx(async c => {
      const before = (await c.query('SELECT count(*)::int n FROM services WHERE business_id = $1', [BIZ])).rows[0].n;
      const { r } = await create(c, `p_business_id => $1, p_name => 'Bad', p_price => 1000, p_deposit_amount => $2`, [BIZ, deposit]);
      expect(r).toEqual({ success: false, reason: 'invalid_deposit' });
      expect((await c.query('SELECT count(*)::int n FROM services WHERE business_id = $1', [BIZ])).rows[0].n).toBe(before);
    }));

    it('a free class accepts only 0; deposit = price is accepted', async () => inTx(async c => {
      expect((await create(c, `p_business_id => $1, p_name => 'Free', p_price => 0, p_deposit_amount => 1`, [BIZ])).r.reason).toBe('invalid_deposit');
      expect((await create(c, `p_business_id => $1, p_name => 'Free', p_price => 0, p_deposit_amount => 0`, [BIZ])).r.success).toBe(true);
      expect((await create(c, `p_business_id => $1, p_name => 'Full', p_price => 1000, p_deposit_amount => 1000`, [BIZ])).r.success).toBe(true);
    }));

    it('one signature; SECURITY DEFINER, search_path=public, owner postgres, EXECUTE service_role only', async () => inTx(async c => {
      expect((await c.query(`SELECT count(*)::int n FROM pg_proc WHERE proname = 'create_class_atomic'`)).rows[0].n).toBe(1);
      expect(await functionState(c, CCA12)).toMatchObject({
        prosecdef: true, proconfig: ['search_path=public'], owner: 'postgres',
        public: false, anon: false, authenticated: false, service_role: true,
      });
      await c.query('SAVEPOINT s');
      await expect(c.query(`SET LOCAL ROLE authenticated; SELECT public.create_class_atomic('${BIZ}'::uuid, 'X')`)).rejects.toThrow(/permission denied/);
      await c.query('ROLLBACK TO SAVEPOINT s');
    }));
  });

  describe('S7 private.scheduling_604_quote', () => {
    const terms = (price: number, deposit: number) => ({ price, deposit });

    it('fixed-price class: 1 spot 500, 3 spots 1,500; deposit = price 3 spots 3,000', async () => inTx(async c => {
      const s = await makeService(c, {});
      expect(await quoteDue(c, s, 1, terms(1000, 500))).toBe(500);
      expect(await quoteDue(c, s, 3, terms(1000, 500))).toBe(1500);
      const full = await makeService(c, { deposit: 1000 });
      expect(await quoteDue(c, full, 3, terms(1000, 1000))).toBe(3000);
    }));

    it('a legacy fixed-price class deposit above the price is capped at price x spots', async () => inTx(async c => {
      const s = await makeService(c, {});
      // The CHECK refuses this on write today; legacy rows predate it (NOT VALID).
      await c.query('ALTER TABLE services DROP CONSTRAINT services_deposit_amount_authority_chk');
      await c.query('UPDATE services SET deposit_amount = 1500 WHERE id = $1', [s]);
      expect(await quoteDue(c, s, 3, terms(1000, 1500))).toBe(3000);
    }));

    it('a promo discount lowers the cap', async () => inTx(async c => {
      const s = await makeService(c, { deposit: 1000 });
      const promo = randomUUID();
      await c.query(`INSERT INTO promo_codes (id, business_id, code, discount_type, discount_value, max_uses, current_uses, is_active)
        VALUES ($1, $2, $3, 'fixed', 200, 5, 0, true)`, [promo, BIZ, `P726${run}`]);
      const r = await c.query(`SELECT private.scheduling_604_quote($1, $2, NULL, 3, '[]'::jsonb, $3, $4::jsonb) AS q`,
        [BIZ, s, promo, JSON.stringify({ price: 1000, deposit: 1000, discount: 200, country: 'NG' })]);
      expect(Number(r.rows[0].q.deposit)).toBe(2400);
    }));

    it('variable-price class: deposit x spots, no cap; the total is at least that', async () => inTx(async c => {
      const s = await makeService(c, { price: 100, deposit: 500, variable: true });
      const r = await c.query(`SELECT private.scheduling_604_quote($1, $2, NULL, 3, '[]'::jsonb, NULL, $3::jsonb) AS q`,
        [BIZ, s, JSON.stringify({ price: 100, deposit: 500, discount: 0, country: 'NG' })]);
      expect(Number(r.rows[0].q.deposit)).toBe(1500);
      expect(Number(r.rows[0].q.total)).toBe(1500);
    }));

    it('non-class and a null is_class: one deposit per booking (unchanged)', async () => inTx(async c => {
      expect(await quoteDue(c, await makeService(c, { isClass: false }), 3, terms(1000, 500))).toBe(500);
      expect(await quoteDue(c, await makeService(c, { isClass: null }), 3, terms(1000, 500))).toBe(500);
    }));

    it("source 'public' unchanged (deposit x party for every item)", async () => inTx(async c => {
      expect(await quoteDue(c, await makeService(c, {}), 3, { ...terms(1000, 500), source: 'public' })).toBe(1500);
      expect(await quoteDue(c, await makeService(c, { isClass: false }), 3, { ...terms(1000, 500), source: 'public' })).toBe(1500);
    }));

    it("Payment Collection 'free' -> 0; a package redemption -> 0", async () => inTx(async c => {
      const s = await makeService(c, {});
      await setMode(c, 'free');
      expect(await quoteDue(c, s, 3, terms(1000, 500))).toBe(0);
      await setMode(c, 'deposit_only');
      expect(await quoteDue(c, s, 3, { ...terms(1000, 500), _tax_package_redemption: true })).toBe(0);
    }));

    it('attributes, defaults, owner and grants as M531', async () => inTx(async c => {
      const q = await functionState(c, QUOTE);
      expect(q).toMatchObject({ prosecdef: true, proconfig: ['search_path=public, extensions'], owner: 'postgres',
        public: false, anon: false, authenticated: false, service_role: false });
      expect(q.args).toContain('p_require_tax_confirmation boolean DEFAULT true');
    }));
  });

  describe('S7 bookings through the authority', () => {
    it('book_slot_authoritative_604 commits a 3-spot class at the per-spot deposit and refuses the per-booking amount', async () => inTx(async c => {
      const s = await makeService(c, {});
      const session = await classSession(c, s);
      const { r } = await bookSlot(c, s, session, 1500, 3000, { price: 1000, deposit: 500 }, 11);
      expect(r).toMatchObject({ slot_available: true, committed_total: 3000, committed_deposit: 1500 });
      const stale = await classSession(c, s);
      await c.query('SAVEPOINT s');
      await expect(bookSlot(c, s, stale, 500, 3000, { price: 1000, deposit: 500 }, 12)).rejects.toThrow(/terms_changed/);
      await c.query('ROLLBACK TO SAVEPOINT s');
      expect((await c.query('SELECT count(*)::int n FROM bookings WHERE class_session_id = $1', [stale])).rows[0].n).toBe(0);
    }));

    it('F11: a manual 3-spot class booking commits with deposit 0 (unchanged)', async () => inTx(async c => {
      const s = await makeService(c, {});
      const session = await classSession(c, s);
      const { m } = await asRole<{ m: Record<string, unknown> }>(c, 'service_role', `SELECT to_jsonb(m) AS m FROM public.book_manual_slot_authoritative_604(
        p_business_id => $1, p_user_id => $2, p_service_id => $3, p_staff_id => NULL, p_date => '2027-12-01', p_time => '10:00', p_party_size => 3,
        p_max_capacity => 10, p_guest_name => 'Desk', p_guest_phone => $5, p_guest_email => NULL, p_notes => NULL, p_total_amount => 3000,
        p_staff_name => NULL, p_class_session_id => $4, p_expected_terms => $6::jsonb) m`,
        [BIZ, OWNER, s, session, phone(13), JSON.stringify({ price: 1000, deposit: 500, discount: 0, country: 'NG' })]);
      expect(m).toMatchObject({ slot_available: true, committed_total: 3000, committed_deposit: 0 });
    }));
  });

  describe('Rollback (app first, then the database)', () => {
    it('restores the exact M325 function and M531 quote with their attributes and grants; re-applying M726 gives M726 again', async () => {
      psqlFile(ROLLBACK);
      await inTx(async c => {
        expect((await c.query(`SELECT count(*)::int n FROM pg_proc WHERE proname = 'create_class_atomic'`)).rows[0].n).toBe(1);
        const cca = await functionState(c, CCA11);
        expect(cca).toMatchObject({ prosecdef: true, proconfig: ['search_path=public'], owner: 'postgres',
          public: false, anon: false, authenticated: false, service_role: true });
        expect(cca.prosrc).toBe(M325_CLASS_BODY);
        const q = await functionState(c, QUOTE);
        expect(q).toMatchObject({ prosecdef: true, proconfig: ['search_path=public, extensions'], owner: 'postgres',
          public: false, anon: false, authenticated: false, service_role: false });
        expect(q.prosrc).toBe(M531_QUOTE_BODY);
        // After the rollback a class deposit is per booking again
        const s = await makeService(c, {});
        expect(await quoteDue(c, s, 3, { price: 1000, deposit: 500 })).toBe(500);
      });
      psqlFile(M726);
      await inTx(async c => {
        expect(await functionState(c, CCA12)).toMatchObject({ prosecdef: true, owner: 'postgres', service_role: true, authenticated: false });
        expect(await quoteDue(c, await makeService(c, {}), 3, { price: 1000, deposit: 500 })).toBe(1500);
      });
    }, 120000);
  });
});
