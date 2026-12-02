/**
 * Stripe's fee on payments Waaiio holds: what counts as proof of the fee, and the
 * capture setting that makes the fee ready. Stripe HTTP is synthetic.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchHeldStripeFee } from '../stripe-held-fee';
import { StripeGateway } from '../stripe';
import { buildSavedCardPIParams, chargeStripeSavedCard } from '../stripe-saved-card';

const warn = vi.hoisted(() => vi.fn());
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), withContext: (ctx: object) => ({ error: vi.fn(), info: vi.fn(), warn: (m: string) => warn(ctx, m) }) } }));
vi.mock('@/lib/observability', () => ({ observeProvider: (_: unknown, fn: () => unknown) => fn() }));

const CAPTURE = 'payment_intent_data[capture_method]';
const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubEnv('STRIPE_SECRET_KEY', 'not-a-real-key'); vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset(); warn.mockReset();
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('fetchHeldStripeFee', () => {
  const usd = { amount: 10000, currency: 'usd', fee: 320, exchange_rate: null as number | null };
  const gbp = { amount: 12700, currency: 'usd', fee: 411, exchange_rate: 1.27 as number | null };
  const answer = (balance: unknown, charge: object = {}, intent: object = {}) => fetchMock.mockResolvedValue({ ok: true, status: 200,
    json: async () => ({ transfer_data: null, latest_charge: { amount: 10000, currency: 'usd', balance_transaction: balance, ...charge }, ...intent }) });
  const fee = (over: object = {}, pi: string | undefined = 'pi_1') =>
    fetchHeldStripeFee({ id: 'pay-1', amount: 100, currency: 'USD', metadata: { payment_origin: 'platform' }, ...over }, pi);
  const notRecorded = async (value: Promise<number | undefined>, reason: string) => {
    expect(await value).toBeUndefined();
    expect(warn).toHaveBeenCalledWith({ op: 'stripe-held-fee', paymentId: 'pay-1' }, `[STRIPE-FEE] Fee not recorded: ${reason}`);
  };

  it.each([[320, 3.2], [0, 0], [1, 0.01], [29, 0.29], [10000, 100]])('same currency: %s minor units is %s', async (minor, major) => {
    answer({ ...usd, fee: minor });
    expect(await fee()).toBe(major);
    expect(warn).not.toHaveBeenCalled();
  });
  it('reads the fee with the platform key and no connected account', async () => {
    answer(usd); await fee();
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.stripe.com/v1/payment_intents/pi_1?expand[]=latest_charge.balance_transaction');
    expect(fetchMock.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer not-a-real-key' });
  });
  it.each([
    // charge amount x rate = settled amount, so fee / rate is in the payment's currency.
    ['stronger payment currency', 'GBP', gbp, 3.24],
    ['weaker payment currency', 'CAD', { amount: 7200, currency: 'usd', fee: 239, exchange_rate: 0.72 }, 3.32],
    ['half a cent rounds up', 'CAD', { amount: 20000, currency: 'usd', fee: 5, exchange_rate: 2 }, 0.03],
    ['settled amount one unit off by rounding', 'GBP', { ...gbp, amount: 12701 }, 3.24],
  ])('converts: %s', async (_name, currency, balance, expected) => {
    answer(balance, { currency: currency.toLowerCase() });
    expect(await fee({ currency })).toBe(expected);
  });
  it.each([
    ['no rate', { ...gbp, exchange_rate: null }, 'no_exchange_rate'],
    ['zero rate', { ...gbp, exchange_rate: 0 }, 'no_exchange_rate'],
    ['negative rate', { ...gbp, exchange_rate: -1.27 }, 'no_exchange_rate'],
    ['not-a-number rate', { ...gbp, exchange_rate: NaN }, 'no_exchange_rate'],
    ['text rate', { ...gbp, exchange_rate: '1.27' }, 'no_exchange_rate'],
    ['upside-down rate', { ...gbp, exchange_rate: 1 / 1.27 }, 'inconsistent_exchange_rate'],
    ['amounts two units apart', { ...gbp, amount: 12702 }, 'inconsistent_exchange_rate'],
    ['zero-decimal settlement', { amount: 1900000, currency: 'jpy', fee: 60000, exchange_rate: 190 }, 'unsupported_currency'],
    ['unknown settlement currency', { ...gbp, currency: 'x' }, 'stripe_unavailable'],
    ['fractional fee', { ...gbp, fee: 4.11 }, 'inconsistent_stripe_amounts'],
    ['negative fee', { ...gbp, fee: -1 }, 'inconsistent_stripe_amounts'],
    ['missing fee', { ...gbp, fee: undefined }, 'inconsistent_stripe_amounts'],
    ['missing settled amount', { ...gbp, amount: undefined }, 'inconsistent_stripe_amounts'],
    ['not ready (null)', null, 'balance_transaction_not_ready'],
    ['not expanded', 'txn_1', 'balance_transaction_not_ready'],
  ])('never guesses: %s', async (_name, balance, reason) => {
    answer(balance, { currency: 'gbp' });
    await notRecorded(fee({ currency: 'GBP' }), reason);
  });
  it('same currency with a settled amount that does not match is not used', async () => {
    answer({ ...usd, amount: 9000 });
    await notRecorded(fee(), 'inconsistent_exchange_rate');
  });
  it('zero-decimal payment currency is not used', async () => {
    answer({ amount: 10000, currency: 'jpy', fee: 320, exchange_rate: null }, { currency: 'jpy' });
    await notRecorded(fee({ currency: 'JPY' }), 'unsupported_currency');
  });
  it.each([['amount', { amount: 9999 }], ['currency', { currency: 'cad' }]])('a charge with another %s is not used', async (_name, charge) => {
    answer(usd, charge);
    await notRecorded(fee(), 'inconsistent_stripe_amounts');
  });
  it('HTTP and network failures are not an error', async () => {
    fetchMock.mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({}) });
    await notRecorded(fee(), 'stripe_http_429');
    fetchMock.mockRejectedValueOnce(new Error('socket'));
    await notRecorded(fee(), 'stripe_unavailable');
  });
  it.each([
    ['own keys', { metadata: { payment_origin: 'byo' } }], ['own keys (legacy)', { metadata: { byo: true } }],
    ['Connect', { metadata: { payment_origin: 'connect' } }], ['Connect (legacy)', { metadata: { connect: true } }],
    ['unknown origin', { metadata: { payment_origin: 'other' } }],
  ])('never asks Stripe about a payment Waaiio does not hold: %s', async (_name, over) => {
    expect(await fee(over)).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled();
  });
  it('ignores a destination charge', async () => {
    answer(usd, {}, { transfer_data: { destination: 'acct_1' } });
    expect(await fee()).toBeUndefined();
  });
  it('needs a PaymentIntent and a key', async () => {
    expect(await fee({}, 'cs_test_1')).toBeUndefined();
    expect(await fetchHeldStripeFee({ id: 'p', amount: 1, currency: 'USD', metadata: null })).toBeUndefined();
    vi.stubEnv('STRIPE_SECRET_KEY', '');
    expect(await fee()).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('capture at once, on Waaiio-held checkouts only', () => {
  const input = { amount: 50, currency: 'USD', userId: 'u1', businessName: 'Biz', referenceCode: 'WA-1', phone: '', existingPaymentId: 'pay-1', supabase: { from: vi.fn() } as never };
  /** Stripe's documented rule: one key, one set of parameters, one session. */
  function stripeSessions() {
    const byKey = new Map<string, { body: string; id: string }>(); let opened = 0;
    fetchMock.mockImplementation(async (_url: string, init: { body: string; headers: Record<string, string> }) => {
      const key = init.headers['Idempotency-Key'], known = byKey.get(key);
      if (known && known.body !== init.body) return { ok: false, status: 400, json: async () => ({ error: { type: 'idempotency_error' } }) };
      if (!known) byKey.set(key, { body: init.body, id: `cs_test_${++opened}` });
      const id = byKey.get(key)!.id;
      return { ok: true, status: 200, json: async () => ({ id, url: `https://checkout.stripe.com/c/pay/${id}` }) };
    });
    return { opened: () => opened, seed: async (body: URLSearchParams, key: string) => { byKey.set(key, { body: body.toString(), id: `cs_test_${++opened}` }); } };
  }
  const sent = (call = 0) => new URLSearchParams(fetchMock.mock.calls[call][1].body);

  it('sends capture_method=automatic', async () => {
    stripeSessions();
    await new StripeGateway().initializePayment(input);
    expect(sent().get(CAPTURE)).toBe('automatic');
  });
  it.each([
    ['destination charge', { stripeAccountId: 'acct_1', platformFeeAmount: 2 }],
    ['own Stripe keys', { isByo: true, byoSecretKey: 'x' }],
    ['Connect', { connectAccountId: 'acct_2' }],
  ])('does not send it on a %s', async (_name, over) => {
    stripeSessions();
    await new StripeGateway().initializePayment({ ...input, ...over });
    expect(sent().get(CAPTURE)).toBeNull();
  });
  it('a retry of a checkout opened before this change returns that same checkout, never a second one', async () => {
    const stripe = stripeSessions();
    await new StripeGateway().initializePayment({ ...input, referenceCode: 'PROBE' });
    const before = sent(); before.delete(CAPTURE);
    const oldBody = new URLSearchParams(before.toString().replaceAll('PROBE', 'WA-1'));
    await stripe.seed(oldBody, 'checkout_WA-1');
    fetchMock.mockClear();
    const result = await new StripeGateway().initializePayment(input);
    expect(result).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_test_2', reference: 'cs_test_2' });
    expect(fetchMock.mock.calls.map(c => c[1].headers['Idempotency-Key'])).toEqual(['checkout_WA-1', 'checkout_WA-1']);
    expect(sent(1).get(CAPTURE)).toBeNull();
    expect(stripe.opened()).toBe(2);
  });
  it('a retry after this change reuses the new checkout', async () => {
    const stripe = stripeSessions();
    const a = await new StripeGateway().initializePayment(input), b = await new StripeGateway().initializePayment(input);
    expect(b).toEqual(a); expect(stripe.opened()).toBe(1);
  });
  it('a retry with a different amount still fails closed', async () => {
    const stripe = stripeSessions();
    await new StripeGateway().initializePayment(input);
    expect(await new StripeGateway().initializePayment({ ...input, amount: 60 })).toBeNull();
    expect(stripe.opened()).toBe(1);
  });
  it.each([400, 409, 500])('other Stripe errors are not retried (%s)', async status => {
    fetchMock.mockResolvedValue({ ok: false, status, json: async () => ({ error: { type: 'api_error' } }) });
    expect(await new StripeGateway().initializePayment(input)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  const card = { customerId: 'cus_1', paymentMethodId: 'pm_1', amountCents: 5000, currency: 'USD' };
  it.each([[undefined, 'automatic'], ['acct_1', null]])('saved card, destination %s: capture_method %s; stored replay parameters equal what is sent', async (stripeAccountId, expected) => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'pi_1', status: 'succeeded' }) });
    const stored = buildSavedCardPIParams({ ...card, stripeAccountId });
    await chargeStripeSavedCard({ ...card, stripeAccountId, idempotencyKey: 'sc_charge_1' });
    expect(sent().get('capture_method')).toBe(expected);
    expect(Object.fromEntries(sent())).toEqual(stored);
  });
});
