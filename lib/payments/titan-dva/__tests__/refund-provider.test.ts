import { describe, expect, it, vi } from 'vitest';
import {
  findTitanDvaRefundCandidate,
  TitanDvaRefundProvider,
  type TitanDvaRefundRecord,
  type TitanDvaRefundSource,
} from '../refund-provider';

const config = { domain: 'test' as const, integrationId: 1234, secretKey: ['sk_test', 'syntheticfixture'].join('_') };
const restrictedTestKey = ['rk_test', 'syntheticfixture'].join('_');
const testKeys = [config.secretKey, restrictedTestKey];
const liveKey = ['sk_live', 'syntheticfixture'].join('_');
const restrictedLiveKey = ['rk_live', 'syntheticfixture'].join('_');
const source: TitanDvaRefundSource = {
  transactionId: '333', reference: 'provider-transaction-333', amountKobo: 100_000,
  feeKobo: 1_000, domain: 'test', integrationId: config.integrationId,
  accountNumber: '1234567890', customerCode: 'CUS_refundfixture',
};
const ledgerKey = '00000000-0000-4000-8000-000000000001:00000000-0000-4000-8000-000000000002:1';
const otherKey = ledgerKey.replace(/:1$/, ':2');
const attempt = { amountKobo: 20_000, ledgerKey };
const sentAt = '2026-12-19T12:00:00.000Z';
const createdAt = '2026-12-19T12:00:01.000Z';
const scoped = { domain: 'test', integration: config.integrationId };
const charge = {
  domain: 'test', status: 'success', currency: 'NGN', id: 333, reference: source.reference,
  amount: source.amountKobo, fees: source.feeKobo, channel: 'dedicated_nuban',
  customer: { customer_code: source.customerCode },
  authorization: { channel: 'dedicated_nuban', receiver_bank_account_number: source.accountNumber },
  split: {}, subaccount: {}, fees_split: null,
};
const providerRefund = {
  ...scoped, id: 501, transaction: { id: 333, reference: source.reference }, amount: attempt.amountKobo,
  currency: 'NGN', status: 'processed', createdAt, refunded_at: '2026-12-19T12:01:00.000Z', merchant_note: ledgerKey,
};

function envelope(data: unknown, meta?: unknown): Response {
  return new Response(JSON.stringify({ status: true, data, ...(meta === undefined ? {} : { meta }) }), { status: 200 });
}

function fixture(options: {
  secretKey?: string;
  scopeDenied?: boolean;
  sourceDenied?: boolean;
  charge?: Record<string, unknown>;
  scope?: Record<string, unknown>;
  dispatch?: () => Response | Promise<Response>;
  get?: () => Response | Promise<Response>;
  list?: (query: URLSearchParams) => Response | Promise<Response>;
} = {}) {
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === '/customer') return options.scopeDenied
      ? new Response('{"status":false}', { status: 403 }) : envelope([options.scope ?? scoped]);
    if (url.pathname.startsWith('/transaction/verify/')) return options.sourceDenied
      ? new Response('{"status":false}', { status: 403 }) : envelope(options.charge ?? charge);
    if (url.pathname === '/refund' && init?.method === 'POST') return options.dispatch?.() ?? envelope(providerRefund);
    if (url.pathname.startsWith('/refund/')) return options.get?.() ?? envelope(providerRefund);
    if (url.pathname === '/refund') return options.list?.(url.searchParams) ?? envelope([], { total: 0, pageCount: 0, page: 1 });
    throw new Error('Unexpected mocked URL');
  });
  const client = new TitanDvaRefundProvider({ ...config, secretKey: options.secretKey ?? config.secretKey }, fetcher as typeof fetch);
  const posts = () => fetcher.mock.calls.filter(([, init]) => init?.method === 'POST');
  return { fetcher, client, posts };
}

const granted = () => Promise.resolve(true);
const window = { from: '2026-12-19T11:55:00.000Z', to: '2026-12-19T12:05:00.000Z' };

describe('Titan DVA Paystack refund adapter', () => {
  it.each(testKeys)('uses the exact verified source reference, no unproven idempotency header, one leased POST (key case %#)', async (secretKey) => {
    const f = fixture({ secretKey });
    const claim = vi.fn(granted);
    expect(await f.client.dispatchOnce(source, attempt, claim)).toEqual({ status: 'submitted', refundId: '501' });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(f.posts()).toHaveLength(1);
    const [url, req] = f.posts()[0];
    expect(url).toBe('https://api.paystack.co/refund');
    expect(JSON.parse(String(req?.body))).toEqual({
      transaction: source.reference, amount: attempt.amountKobo, currency: 'NGN', merchant_note: ledgerKey,
    });
    expect(new Headers(req?.headers).has('Idempotency-Key')).toBe(false);
    expect(req?.redirect).toBe('error');
    expect(f.fetcher.mock.calls.some(([path]) => String(path).includes('/refund/501'))).toBe(false);
    expect(f.fetcher.mock.calls.every(([, req]) => new Headers(req?.headers).get('Authorization') === `Bearer ${secretKey}`)).toBe(true);
  });

  it('preserves the generic live secret constructor without calling a provider', () => {
    const fetcher = vi.fn<typeof fetch>();
    expect(() => new TitanDvaRefundProvider({ ...config, domain: 'live', secretKey: liveKey }, fetcher)).not.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ['test', liveKey], ['test', restrictedLiveKey], ['live', restrictedLiveKey],
    ['live', restrictedTestKey], ['live', config.secretKey], ['test', 'pk_test_fixture'],
    ['test', 'rk_test_'], ['test', 'rk_test_bad_suffix'], ['test', 'RK_test_fixture'],
    ['test', 'rk_test_fixture\n'], ['test', 'sk_test_fixture\r\n'],
    ['test', 'rk_test_fixture\u2028'], ['test', 'rk_test_fixture\u0000'], ['live', `${liveKey}\n`],
  ] as const)('rejects wrong-domain or malformed credentials (case %#)', (domain, secretKey) => {
    const fetcher = vi.fn<typeof fetch>();
    expect(() => new TitanDvaRefundProvider({ ...config, domain, secretKey }, fetcher)).toThrow('configuration');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { scopeDenied: true },
    { sourceDenied: true },
    { scope: { ...scoped, integration: 999 } },
    { scope: { ...scoped, domain: 'live' } },
  ])('restricted-key scope and identity must be proven before the refund lease (case %#)', async options => {
    const f = fixture({ ...options, secretKey: restrictedTestKey });
    const claim = vi.fn(granted);
    expect(await f.client.dispatchOnce(source, attempt, claim)).toEqual({ status: 'blocked', reason: 'source_unverified' });
    expect(claim).not.toHaveBeenCalled();
    expect(f.posts()).toHaveLength(0);
  });

  it('does not retry a possibly emitted restricted-key POST when permission is denied', async () => {
    const f = fixture({ secretKey: restrictedTestKey, dispatch: () => new Response('{"status":false}', { status: 403 }) });
    const claim = vi.fn(granted);
    expect(await f.client.dispatchOnce(source, attempt, claim)).toEqual({ status: 'provider_unclear' });
    expect(claim).toHaveBeenCalledTimes(1);
    expect(f.posts()).toHaveLength(1);
  });

  it.each([
    { ...source, reference: 'dva_internal_not_provider' },
    { ...source, integrationId: 999 },
    { ...source, domain: 'live' as const },
  ])('rejects unverified source inputs without network traffic', async invalid => {
    const f = fixture();
    expect(await f.client.dispatchOnce(invalid, attempt, granted)).toEqual({ status: 'blocked', reason: 'invalid_input' });
    expect(f.fetcher).not.toHaveBeenCalled();
  });

  it.each([
    { scope: { ...scoped, integration: 999 } },
    { charge: { ...charge, domain: 'live' } },
    { charge: { ...charge, amount: 999 } },
    { charge: { ...charge, channel: 'card' } },
    { charge: { ...charge, split: { code: 'other' } } },
    { charge: { ...charge, authorization: { ...charge.authorization, receiver_bank_account_number: '9999999999' } } },
  ])('fails closed before claim or POST on mismatched source evidence', async options => {
    const f = fixture(options);
    const claim = vi.fn(granted);
    expect(await f.client.dispatchOnce(source, attempt, claim)).toEqual({ status: 'blocked', reason: 'source_unverified' });
    expect(claim).not.toHaveBeenCalled();
    expect(f.posts()).toHaveLength(0);
  });

  it('does not send if the durable lease is denied or if source is reversed', async () => {
    const f = fixture();
    expect(await f.client.dispatchOnce(source, attempt, async () => false)).toEqual({ status: 'blocked', reason: 'lease_denied' });
    expect(f.posts()).toHaveLength(0);
    const reversed = fixture({ charge: { ...charge, status: 'reversed' } });
    expect(await reversed.client.dispatchOnce(source, attempt, granted)).toEqual({ status: 'blocked', reason: 'source_reversed' });
    expect(reversed.posts()).toHaveLength(0);
  });

  it.each([
    () => new Response('{"status":false}', { status: 400 }),
    () => new Response('{"status":false}', { status: 500 }),
    () => Promise.reject(new Error('secret or provider detail')),
    () => new Response('bad-json', { status: 200 }),
    () => envelope({ ...providerRefund, integration: 9 }),
    () => envelope({ ...providerRefund, transaction: 808 }),
    () => envelope({ ...providerRefund, merchant_note: otherKey }),
  ])('keeps every uncertain POST result pending and never retries', async dispatch => {
    const f = fixture({ dispatch });
    expect(await f.client.dispatchOnce(source, attempt, granted)).toEqual({ status: 'provider_unclear' });
    expect(f.posts()).toHaveLength(1);
  });

  it.each(testKeys)('verifies a refund by exact ID, including a reversed source after a processed partial refund (key case %#)', async (secretKey) => {
    const f = fixture({ charge: { ...charge, status: 'reversed' }, secretKey });
    const result = await f.client.verifyRefund(source, { ...attempt, refundId: '501' });
    expect(result).toMatchObject({ status: 'verified', refund: {
      refundId: '501', transactionId: '333', amountKobo: attempt.amountKobo, status: 'processed', merchantNote: ledgerKey,
    } });
    expect(f.posts()).toHaveLength(0);
    const paths = f.fetcher.mock.calls.map(([url]) => String(url));
    expect(paths).toContain('https://api.paystack.co/refund/501');
    expect(f.fetcher.mock.calls.every(([, req]) => new Headers(req?.headers).get('Authorization') === `Bearer ${secretKey}`)).toBe(true);
  });

  it('retains needs-attention as a nonterminal status', async () => {
    const f = fixture({ get: () => envelope({ ...providerRefund, status: 'needs-attention', refunded_at: null }) });
    expect(await f.client.verifyRefund(source, { ...attempt, refundId: '501' })).toMatchObject({ status: 'verified', refund: { status: 'needs-attention' } });
  });

  it.each([
    { ...providerRefund, id: 502 },
    { ...providerRefund, amount: 20001 },
    { ...providerRefund, integration: 999 },
    { ...providerRefund, domain: 'live' },
    { ...providerRefund, currency: 'USD' },
    { ...providerRefund, transaction: { id: 333, reference: 'wrong-ref' } },
    { ...providerRefund, transaction: 444 },
    { ...providerRefund, merchant_note: otherKey },
    { ...providerRefund, status: 'unknown' },
    { ...providerRefund, refunded_at: null },
  ])('never certifies success from mismatched or incomplete refund readback', async row => {
    const f = fixture({ get: () => envelope(row) });
    expect(await f.client.verifyRefund(source, { ...attempt, refundId: '501' })).toEqual({ status: 'verification_failed' });
    expect(f.posts()).toHaveLength(0);
  });

  it('reads every page without the uncertain transaction filter', async () => {
    const unrelated = Array.from({ length: 50 }, (_, i) => ({ ...providerRefund, id: 1000 + i, transaction: 444, merchant_note: 'private text' }));
    const f = fixture({ list: query => {
      expect(query.has('transaction')).toBe(false);
      expect(query.get('from')).toBe('2026-12-19');
      expect(query.get('to')).toBe('2026-12-20');
      const page = Number(query.get('page'));
      return envelope(page === 1 ? unrelated : [providerRefund], { page, pageCount: 2, total: 51 });
    } });
    const result = await f.client.listRefunds(source, window);
    expect(result).toMatchObject({ status: 'complete', refunds: [{ refundId: '501', transactionId: '333' }] });
    expect(f.fetcher.mock.calls.filter(([url]) => String(url).includes('/refund?'))).toHaveLength(2);
    expect(f.posts()).toHaveLength(0);
  });

  it.each([
    { total: 1, pageCount: 1 },
    { total: 2, pageCount: 1, page: 1 },
    { total: 1, pageCount: 2, page: 1 },
    { total: 5001, pageCount: 101, page: 1 },
  ])('refuses malformed, short, or over-cap paginated listings', async meta => {
    const f = fixture({ list: () => envelope([providerRefund], meta) });
    expect(await f.client.listRefunds(source, window)).toEqual({ status: 'lookup_failed' });
  });

  it('refuses duplicate or drifting pages instead of reporting no candidate', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ ...providerRefund, id: 1000 + i }));
    for (const second of [{ data: [rows[0]], total: 51 }, { data: [providerRefund], total: 52 }]) {
      const f = fixture({ list: query => Number(query.get('page')) === 1
        ? envelope(rows, { page: 1, pageCount: 2, total: 51 })
        : envelope(second.data, { page: 2, pageCount: 2, total: second.total }) });
      expect(await f.client.listRefunds(source, window)).toEqual({ status: 'lookup_failed' });
    }
  });

  it('never returns an unrelated provider note in evidence', async () => {
    const f = fixture({ list: () => envelope([{ ...providerRefund, merchant_note: 'unstructured private text' }], { total: 1, pageCount: 1, page: 1 }) });
    const listed = await f.client.listRefunds(source, window);
    expect(listed).toMatchObject({ status: 'complete', refunds: [{ merchantNote: null, merchantNotePresent: true }] });
    expect(JSON.stringify(listed)).not.toContain('private text');
  });
});

describe('DVA candidate adoption fence', () => {
  const refund: TitanDvaRefundRecord = { refundId: '501', transactionId: '333', amountKobo: attempt.amountKobo, status: 'pending', createdAt, refundedAt: null, merchantNote: ledgerKey, merchantNotePresent: true };
  const find = (refunds: TitanDvaRefundRecord[], proven = false, adopted = new Set<string>()) =>
    findTitanDvaRefundCandidate(source, { ...attempt, sentAt }, { status: 'complete', refunds }, adopted, proven);

  it('uses note only once proven, and skips IDs already durably adopted', () => {
    expect(find([refund], true)).toEqual({ status: 'candidate', refund });
    expect(find([refund], true, new Set(['501']))).toEqual({ status: 'none' });
    expect(find([{ ...refund, merchantNote: otherKey }], true)).toEqual({ status: 'unclear' });
  });

  it('requires the exact send time when merchant note proof is unavailable', () => {
    const withoutNote = { ...refund, merchantNote: null, merchantNotePresent: false };
    expect(find([withoutNote])).toEqual({ status: 'candidate', refund: withoutNote });
    expect(find([{ ...withoutNote, createdAt: '2026-12-19T11:59:59.000Z' }])).toEqual({ status: 'unclear' });
    expect(find([withoutNote, { ...withoutNote, refundId: '502' }])).toEqual({ status: 'unclear' });
  });

  it('cannot interpret a failed list as a successful empty lookup', () => {
    expect(findTitanDvaRefundCandidate(source, { ...attempt, sentAt }, { status: 'lookup_failed' }, new Set(), false)).toEqual({ status: 'unclear' });
  });
});
