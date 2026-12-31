/**
 * M711 / #1608@r5 F1 at handler level: the figure the managed web-shop card checkout hands the
 * provider is the figure the database stored, with and without a passed-on payment fee.
 *
 * The acceptance for F1 is deliberately NOT a read of `payments`: what the customer is charged is
 * the amount in the outgoing provider request, and a row can look right while that figure differs
 * (#1608@r5 S1a). So every case here asserts the Paystack initialize body, and the arguments the
 * handler passed into prepare, against the dispatch figure the database returned.
 *
 * Mocked: the provider HTTP call, the gateway resolver, the credential classifier and the encryption
 * helper, exactly as lib/shop/web-bank-card.test.ts mocks them. The RPC layer is a fixture that
 * behaves like the real chain: prepare returns an attempt, and dispatch reports the amount the
 * database would have stored for the line the handler passed in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { launchManagedCard } from '@/lib/shop/web-bank-card';
import type { ManagedAccess } from '@/lib/shop/web-bank-service';

const BIZ = '11111111-1111-4111-8111-111111111111', ORDER = '22222222-2222-4222-8222-222222222222';
const CUSTOMER = '33333333-3333-4333-8333-333333333333', ATTEMPT = '44444444-4444-4444-8444-444444444444';
const PAYMENT = '55555555-5555-4555-8555-555555555555', REQUEST = '77777777-7777-4777-8777-777777777777';
const CONFIG = '99999999-9999-4999-8999-999999999999', INTENT = `WB-${ORDER}-${REQUEST}`;
const SALE = 4_000, LINE = 80, WAAIIO_FEE = 100;

const fee = vi.hoisted(() => ({ answer: null as { fee: number | null; configVersionId?: string | null } | null, seen: [] as unknown[] }));
vi.mock('@/lib/encryption', () => ({ decryptToken: () => 'sk_test_byo_fixture' }));
vi.mock('@/lib/payments/gateway-resolver', () => ({ resolveBusinessGateway: async () => ({ gateway: 'paystack', currency: 'NGN' }) }));
vi.mock('@/lib/payments/saved-card-compat', async original => ({
  ...(await original<typeof import('@/lib/payments/saved-card-compat')>()),
  classifyBusinessPaymentCredential: async () => ({ classification: 'platform', credential: null }),
}));
vi.mock('@/lib/payments/customerFeeWriter', () => ({
  resolveCustomerFeeForPayment: async (_db: unknown, inputs: unknown) => {
    fee.seen.push(inputs);
    return fee.answer ?? { fee: null };
  },
}));

const fetchMock = vi.fn();
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
const identity = () => json({ status: true, data: [{ integration: 123, domain: 'test', email: 'discard@example.test' }] });
const created = () => json({ status: true, data: { reference: INTENT, authorization_url: 'https://checkout.paystack.com/fixture', access_code: 'fixture' } });

const access: Extract<ManagedAccess, { kind: 'managed' }> = {
  kind: 'managed',
  tender: { order_id: ORDER, business_id: BIZ, customer_user_id: CUSTOMER, winner_payment_id: null, verified_phone: '+2348011111111' },
  digest: 'a'.repeat(64),
  status: { order_id: ORDER, reference_code: 'ORD-1', order_status: 'pending', method: 'card', revision: 1, state: 'open',
    card_deadline: '2026-12-30T12:00:00Z', bank_deadline: null, offer_id: null, offer_state: null, accepted_proof_id: null,
    checkout_url: null, total_amount: SALE },
};

/** The status payload the route holds, with the order total it carries (#1608@r6 S3.1c). Passing
 *  `undefined` is a payload without the key, which must charge the sale alone. */
const accessWith = (total: number | undefined): Extract<ManagedAccess, { kind: 'managed' }> =>
  ({ ...access, status: { ...access.status, total_amount: total } });

/**
 * The database as this path actually behaves: prepare accepts the line only when the goods figure
 * the handler passed is the order total the database itself holds, and dispatch then reports the
 * charge the database stored. `stored` is what `payments.amount` would hold.
 */
function world(opts: { orderTotal?: number } = {}) {
  /** The total the ORDER ROW holds, which is what prepare reads and stores. The status payload's
   *  figure is passed separately, and the database accepts a line only when the two agree. */
  const total = opts.orderTotal ?? SALE;
  const route = { locator_kind: 'none', locator_id: null, payment_origin: 'platform', provider_connection_id: null,
    payout_destination: null, byo_platform_subaccount: null, account_identity: 'paystack:123:test' };
  const state = { stored: total, line: null as number | null };
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>): Promise<{ error: null; data: unknown }> => {
    if (name.includes('card_prepare')) {
      const line = args.p_customer_fee as number | null;
      // The database's own acceptance, mirrored: S2.1's goods assert and a positive line below the sale.
      state.line = line != null && args.p_fee_goods === total && args.p_fee_config != null && line > 0 && line < total ? line : null;
      state.stored = total + (state.line ?? 0);
      return { error: null, data: { attempt_id: ATTEMPT, payment_id: PAYMENT, state: 'pre_dispatch' } };
    }
    const context = { ...route, metadata_connection_id: null, fee_total: WAAIIO_FEE, credential_revision: null, attempt_id: ATTEMPT,
      payment_id: PAYMENT, revision: 1, gateway: 'paystack', state: 'dispatched', intent_reference: INTENT, provider_reference: null,
      amount: state.stored, currency: 'NGN' };
    if (name.includes('card_context')) return { error: null, data: context };
    if (name.includes('card_dispatch')) return { error: null, data: { ...context, route, deadline: '2026-12-30T12:00:00Z',
      customer_id: CUSTOMER, verified_phone: '+2348011111111', verified_email: null } };
    return { error: null, data: true };
  });
  const from = (table: string) => {
    const q: Record<string, unknown> = {};
    q.select = () => q; q.eq = () => q;
    if (table === 'orders') throw new Error('the managed card route must not read orders (#1608@r6 S3.1c)');
    q.maybeSingle = async () => ({ error: null, data: table === 'payout_accounts' ? { id: null, gateway: 'paystack', subaccount_code: null, stripe_account_id: null }
      : { payout_mode: 'platform_managed', payment_channels: ['card'] } });
    return q;
  };
  return { service: { rpc, from } as unknown as SupabaseClient, rpc, state };
}

const initBody = () => JSON.parse(fetchMock.mock.calls[1][1].body as string) as Record<string, unknown>;
const prepareArgs = (w: ReturnType<typeof world>) => w.rpc.mock.calls[0][1] as Record<string, unknown>;

beforeEach(() => {
  vi.stubEnv('WAAIIO_WEB_BANK_ENABLED', 'true');
  vi.stubEnv('PAYSTACK_SECRET_KEY', ['sk', 'test', 'fixture', '711'].join('_'));
  vi.stubEnv('WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS', JSON.stringify({ paystack: { platform: { id: '123', live: false } } }));
  fee.answer = null; fee.seen = [];
  fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('M711 the managed web-shop card charges what the database stored', () => {
  it('F3/B2 inert: with the fee off, nothing is passed and the charge is the sale, exactly as before', async () => {
    const w = world(); fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(created());
    expect(await launchManagedCard(w.service, access, REQUEST)).toBe('https://checkout.paystack.com/fixture');
    expect(prepareArgs(w)).toMatchObject({ p_customer_fee: null, p_fee_goods: null, p_fee_config: null });
    expect(w.state.stored).toBe(SALE);
    expect(initBody().amount).toBe(SALE * 100);
  });

  it('F1: with a line, the provider is asked for the stored total, to the minor unit', async () => {
    fee.answer = { fee: LINE, configVersionId: CONFIG };
    const w = world(); fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(created());
    expect(await launchManagedCard(w.service, access, REQUEST)).toBeTruthy();
    expect(prepareArgs(w)).toMatchObject({ p_customer_fee: LINE, p_fee_goods: SALE, p_fee_config: CONFIG });
    // The binding claim: what the database stored and what the provider was asked for are one figure.
    expect(w.state.stored).toBe(SALE + LINE);
    expect(initBody().amount).toBe((SALE + LINE) * 100);
    expect(initBody().amount).toBe(Math.round(w.state.stored * 100));
  });

  it('F1: the handler never adds the line itself — it charges whatever dispatch reports', async () => {
    // A database that refuses the line (here S5's pin is missing) stores the sale alone, and the
    // charge must follow the database, not the line the handler computed.
    fee.answer = { fee: LINE, configVersionId: null };
    const w = world({ orderTotal: SALE });
    fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(created());
    expect(await launchManagedCard(w.service, access, REQUEST)).toBeTruthy();
    expect(w.state.line).toBeNull();
    expect(w.state.stored).toBe(SALE);
    expect(initBody().amount).toBe(SALE * 100);
  });

  it('S2.1/S3.1c: the goods figure passed is the total the status payload carries, and the writer is asked for it', async () => {
    fee.answer = { fee: LINE, configVersionId: CONFIG };
    const w = world({ orderTotal: 2_500 }); fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(created());
    await launchManagedCard(w.service, accessWith(2_500), REQUEST);
    expect(fee.seen).toHaveLength(1);
    expect(fee.seen[0]).toMatchObject({ businessId: BIZ, goodsMajor: 2_500, eligibleKind: true, transactionCategory: 'ordering' });
    expect(prepareArgs(w).p_fee_goods).toBe(2_500);
  });

  it('S3.1c fail-closed: a status payload with no order total passes no line and still charges the sale', async () => {
    fee.answer = { fee: LINE, configVersionId: CONFIG };
    const w = world(); fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(created());
    expect(await launchManagedCard(w.service, accessWith(undefined), REQUEST)).toBeTruthy();
    expect(fee.seen).toHaveLength(0);
    expect(prepareArgs(w)).toMatchObject({ p_customer_fee: null, p_fee_goods: null });
    expect(initBody().amount).toBe(SALE * 100);
  });

  it('S2.1 fail-closed: a status total the database does not hold is refused, and the sale alone is charged', async () => {
    fee.answer = { fee: LINE, configVersionId: CONFIG };
    // The payload says one total, the order row holds another: the database refuses the line.
    const w = world({ orderTotal: SALE + 1 }); fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(created());
    expect(await launchManagedCard(w.service, accessWith(SALE), REQUEST)).toBeTruthy();
    expect(prepareArgs(w).p_fee_goods).toBe(SALE);
    expect(w.state.stored).toBe(SALE + 1);
    expect(initBody().amount).toBe(Math.round(w.state.stored * 100));
  });

  it('G1b: 6c changes no split figure — the split still answers to Waaiio\'s fee on the sale', async () => {
    fee.answer = { fee: LINE, configVersionId: CONFIG };
    const w = world(); fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(created());
    await launchManagedCard(w.service, access, REQUEST);
    // A platform route with no payout destination sends no split at all, today and after M711.
    expect(initBody()).not.toHaveProperty('subaccount');
    expect(initBody()).not.toHaveProperty('transaction_charge');
  });
});

describe('#1742 the managed card returns to the order page on the shop domain', () => {
  it('shop domain configured: the provider return is the shop-domain order page', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://staging.waaiio.com');
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'https://staging.waaiio.shop');
    const w = world(); fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(created());
    expect(await launchManagedCard(w.service, access, REQUEST)).toBeTruthy();
    expect(initBody().callback_url).toBe(`https://staging.waaiio.shop/order/${ORDER}`);
  });

  it('shop domain not configured: unchanged app-domain order page', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://staging.waaiio.com');
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', '');
    const w = world(); fetchMock.mockResolvedValueOnce(identity()).mockResolvedValueOnce(created());
    expect(await launchManagedCard(w.service, access, REQUEST)).toBeTruthy();
    expect(initBody().callback_url).toBe(`https://staging.waaiio.com/order/${ORDER}`);
  });
});
