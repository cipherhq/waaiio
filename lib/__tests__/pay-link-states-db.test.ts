/**
 * Pay-link states against the real schema (disposable PostgreSQL with every migration).
 *
 * The real route and the real Supabase client run; each REST read they send becomes SQL here.
 * Every case is one transaction, made read-only before the tap and rolled back after it, so a
 * write by the route would fail the case.
 *
 *   TEST_DATABASE_URL=postgresql://localhost:5432/waaiio_test npx vitest run lib/__tests__/pay-link-states-db.test.ts
 */
import { randomUUID } from 'crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { Client } from 'pg';
import { GET } from '@/app/api/pay/route';
import { encodePaymentId } from '@/lib/payments/pay-link-code';
import { orParts, postgrestStandIn, SUPABASE_URL, type Read, type Row } from './helpers/pay-link-postgrest';

const dbUrl = process.env.TEST_DATABASE_URL || '';
if (process.env.REQUIRE_PG_TESTS === 'true' && !dbUrl) throw new Error('Disposable PostgreSQL is required for the pay-link state proof');
const suite = dbUrl ? describe : describe.skip;

const CHECKOUT = 'https://checkout.paystack.com/own';
const UNAVAILABLE = 'https://www.waaiio.com/payment-success?error=link-expired';
const USER = '00000000-0000-0000-0000-000000000000';

suite('pay-link states (real PostgreSQL)', () => {
  let db: Client;
  let biz: string;
  let otherBiz: string;
  let rest: ReturnType<typeof postgrestStandIn>;

  const condition = (column: string, filter: string, params: unknown[]) => {
    const [root, key] = column.split('->>');
    const op = filter.startsWith('eq.') ? '=' : filter.startsWith('neq.') ? '<>' : null;
    if (!op) throw new Error(`unsupported filter ${filter}`);
    params.push(filter.slice(filter.indexOf('.') + 1));
    return key ? `"${root}"->>'${key}' ${op} $${params.length}` : `"${root}" ${op} $${params.length}`;
  };
  const read = async ({ table, columns, filters }: Read): Promise<Row[]> => {
    const params: unknown[] = [];
    const where = filters.map(([k, v]) =>
      k === 'or' ? `(${orParts(v).map(([c, f]) => condition(c, f, params)).join(' OR ')})` : condition(k, v, params));
    return (await db.query(`SELECT ${columns.map(c => `"${c}"`).join(', ')} FROM public."${table}" WHERE ${where.join(' AND ')}`, params)).rows;
  };

  async function insert(table: string, row: Row): Promise<string> {
    const keys = Object.keys(row);
    const { rows } = await db.query(
      `INSERT INTO public."${table}" (${keys.map(k => `"${k}"`).join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      keys.map(k => row[k]));
    return rows[0].id;
  }

  const business = (name: string) => insert('businesses', {
    owner_id: USER, name, slug: `pay-link-${randomUUID()}`, address: '1 Test', city: 'T', neighborhood: 'T', phone: '+1', country_code: 'NG',
  });
  const ref = () => `T-${randomUUID().slice(0, 8)}`;
  const order = (row: Row = {}) => insert('orders', { reference_code: ref(), business_id: biz, user_id: USER, status: 'pending', total_amount: 5000, ...row });
  const booking = (row: Row = {}) => insert('bookings', {
    reference_code: ref(), business_id: biz, user_id: USER, date: '2027-01-01', time: '10:00', party_size: 1, total_amount: 5000, flow_type: 'scheduling', ...row,
  });
  const stay = (row: Row = {}) => insert('reservations', { business_id: biz, user_id: USER, check_in: '2027-01-01', check_out: '2027-01-02', total_amount: 5000, ...row });
  const invoice = (row: Row = {}) => insert('invoices', { business_id: biz, customer_name: 'Pat', status: 'sent', total_amount: 5000, ...row });
  const payment = (row: Row) => insert('payments', {
    business_id: biz, amount: 5000, gateway_reference: ref(), metadata: { checkout_url: CHECKOUT }, ...row,
  });

  async function tap(id: string) {
    await db.query('SET LOCAL transaction_read_only = on');
    const res = await GET(new NextRequest(`https://www.waaiio.com/api/pay?ref=${encodePaymentId(id)}`, { headers: { 'x-forwarded-for': randomUUID() } }));
    const html = await res.text();
    return { location: res.headers.get('location'), heading: /<h1>(.*?)<\/h1>/.exec(html)?.[1] };
  }
  const opens = { location: CHECKOUT, heading: undefined };
  const today = { location: UNAVAILABLE, heading: undefined };
  const says = (heading: string) => ({ location: null, heading });

  beforeAll(async () => {
    db = new Client({ connectionString: dbUrl });
    await db.connect();
  });
  afterAll(() => db.end());

  beforeEach(async () => {
    await db.query('BEGIN');
    // Only the rows matter here: alert and accounting triggers are other suites' subject.
    await db.query("SET LOCAL session_replication_role = 'replica'");
    biz = await business('Ace Bar');
    otherBiz = await business('Other');
    await db.query("INSERT INTO platform_settings (key, value) VALUES ('pay_link_states', 'true') ON CONFLICT (key) DO UPDATE SET value = 'true'");
    rest = postgrestStandIn(read);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', SUPABASE_URL);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'service-key');
    vi.stubGlobal('fetch', vi.fn(rest.fetchStub));
  });
  afterEach(async () => {
    await db.query('ROLLBACK');
    expect(rest.log.methods.every(m => m === 'GET')).toBe(true);
    expect(rest.log.otherHosts).toEqual([]);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const things: [string, string, (row?: Row) => Promise<string>][] = [
    ['order', 'order_id', order], ['booking', 'booking_id', booking],
    ['ticket', 'booking_id', row => booking({ flow_type: 'ticketing', ...row })],
    ['stay', 'reservation_id', stay], ['invoice', 'invoice_id', invoice],
  ];

  describe.each(things)('%s', (label, column, make) => {
    it.each([['Waaiio', false], ["merchant's own gateway", true]])('opens while open: %s', async (_n, byo) => {
      expect(await tap(await payment({ [column]: await make(), metadata: { checkout_url: CHECKOUT, byo } }))).toEqual(opens);
    });

    it.each([['Waaiio', false], ["merchant's own gateway", true]])('closed: %s', async (_n, byo) => {
      const id = await make({ status: 'cancelled' });
      expect(await tap(await payment({ [column]: id, metadata: { checkout_url: CHECKOUT, byo } }))).toEqual(says(`This ${label} is closed`));
    });

    it.each([['Waaiio', false], ["merchant's own gateway", true]])('paid another way: %s', async (_n, byo) => {
      const id = await make(label === 'invoice' ? { status: 'paid' } : {});
      await payment({ [column]: id, status: 'success', gateway_status: 'success' });
      expect(await tap(await payment({ [column]: id, metadata: { checkout_url: CHECKOUT, byo } }))).toEqual(says(`This ${label} has already been paid`));
    });

    it('deposit paid, balance due: opens', async () => {
      const id = await make();
      await payment({ [column]: id, status: 'success', gateway_status: 'success', amount: 2000 });
      expect(await tap(await payment({ [column]: id }))).toEqual(opens);
    });

    it('paid here', async () => {
      const id = await make();
      expect(await tap(await payment({ [column]: id, status: 'success', gateway_status: 'success', finalization_completed_at: new Date() })))
        .toEqual(says('This link has been paid'));
    });

    it('Stripe session ended', async () => {
      expect(await tap(await payment({ [column]: await make(), gateway: 'stripe', status: 'failed', gateway_status: 'expired' })))
        .toEqual(says('This payment link has timed out'));
    });

    it('another payment under review: general page', async () => {
      const id = await make();
      await payment({ [column]: id, gateway_status: 'review_required:late' });
      expect(await tap(await payment({ [column]: id }))).toEqual(today);
    });

    it("another business's money does not close the link", async () => {
      const id = await make();
      await payment({ [column]: id, business_id: otherBiz, status: 'success', gateway_status: 'success' });
      expect(await tap(await payment({ [column]: id }))).toEqual(opens);
    });

    it('thing of another business: general page', async () => {
      expect(await tap(await payment({ [column]: await make({ business_id: otherBiz }) }))).toEqual(today);
    });
  });

  it('the database stale-order cancel gives "timed out", on both custody routes', async () => {
    const ids: string[] = [];
    for (const byo of [false, true]) {
      const id = await order({ created_at: new Date(Date.now() - 72 * 3600_000) });
      ids.push(await payment({ order_id: id, metadata: { checkout_url: CHECKOUT, byo } }));
      const { rows } = await db.query('SELECT public.cancel_stale_order_atomic($1) AS r', [id]);
      expect(rows[0].r.cancelled).toBe(true);
    }
    for (const id of ids) expect(await tap(id)).toEqual(says('This payment link has timed out'));
  });

  it('a legacy order payment linked only through its metadata', async () => {
    const id = await order({ status: 'cancelled' });
    expect(await tap(await payment({ metadata: { checkout_url: CHECKOUT, order_id: id } }))).toEqual(says('This order is closed'));
  });

  it('a new pending payment has the value the gate opens', async () => {
    const id = await payment({});
    expect((await db.query('SELECT gateway_status FROM payments WHERE id = $1', [id])).rows).toEqual([{ gateway_status: 'pending' }]);
    expect(await tap(id)).toEqual(opens);
  });

  it('switch off: opens exactly as before', async () => {
    await db.query("UPDATE platform_settings SET value = 'false' WHERE key = 'pay_link_states'");
    const id = await order({ status: 'cancelled' });
    expect(await tap(await payment({ order_id: id }))).toEqual(opens);
  });

  it.each(['anon', 'authenticated'])('%s cannot read the switch', async role => {
    await db.query("SET LOCAL session_replication_role = 'origin'");
    await db.query(`SET LOCAL ROLE ${role}`);
    expect((await db.query("SELECT 1 FROM platform_settings WHERE key = 'pay_link_states'")).rows).toEqual([]);
    await db.query('RESET ROLE');
  });
});
