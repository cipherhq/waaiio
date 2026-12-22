/**
 * Refund status query (hourly refund finisher): each adapter's queryRefundStatus must
 * map the provider's real refund statuses, and must answer transport_unknown — never
 * success, failure or pending — when the HTTP answer is not OK or cannot be read.
 * Also: Paystack sends the same connected-account header as its refund POST; Stripe
 * mirrors its refund POST (no Stripe-Account header, refunds live on the platform
 * account); Flutterwave's refund POST sends the amount rounded to 2 decimals.
 * Drives the real adapters with only provider HTTP (fetch) stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaymentGateway } from '@/lib/payments/types';

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
type Reply = { ok?: boolean; status?: number; body?: unknown; unreadable?: boolean };

const ENV_KEYS = [
  'STRIPE_SECRET_KEY', 'PAYSTACK_SECRET_KEY', 'FLUTTERWAVE_SECRET_KEY',
  'PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'SQUARE_ACCESS_TOKEN',
] as const;
const savedEnv: Record<string, string | undefined> = {};
// Obviously fake placeholder, built at runtime.
const FAKE = ['test', 'key', 'placeholder'].join('-');

function stubFetch(route: (url: string) => Reply): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const raw = init?.body;
    let body: unknown = raw;
    if (typeof raw === 'string') {
      try { body = JSON.parse(raw); } catch { body = raw; }
    }
    calls.push({ url, method: init?.method || 'GET', headers: (init?.headers || {}) as Record<string, string>, body });
    const r = route(url);
    const status = r.status ?? 200;
    return {
      ok: r.ok ?? (status >= 200 && status < 300),
      status,
      headers: { get: () => null },
      json: async () => {
        if (r.unreadable) throw new SyntaxError('Unexpected token < in JSON');
        return r.body;
      },
    } as unknown as Response;
  }));
  return calls;
}

beforeEach(() => {
  vi.resetModules();
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    process.env[k] = FAKE;
  }
  vi.doMock('@/lib/logger', () => {
    const l: Record<string, unknown> = { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn() };
    l.withContext = () => l;
    return { logger: l };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const NOT_OK: Reply = { status: 500, body: { status: 'succeeded', data: { status: 'processed' }, refund: { status: 'COMPLETED' } } };

// ── Stripe ───────────────────────────────────────────────────────────────
describe('Stripe queryRefundStatus', () => {
  async function query(reply: Reply, opts?: { byoSecretKey?: string; connectAccountId?: string }) {
    const calls = stubFetch(() => reply);
    const { StripeGateway } = await import('@/lib/payments/stripe');
    // Called through the PaymentGateway interface, exactly as refund-handler does.
    const gateway: PaymentGateway = new StripeGateway();
    const result = await gateway.queryRefundStatus!('re_123', opts);
    return { result, calls };
  }

  it('succeeded → terminal_success', async () => {
    const { result, calls } = await query({ body: { id: 're_123', status: 'succeeded' } });
    expect(result).toEqual({ providerStatus: 'succeeded', outcome: 'terminal_success', providerRefundId: 're_123' });
    expect(calls[0].url).toBe('https://api.stripe.com/v1/refunds/re_123');
  });
  it('failed / canceled → terminal_failure', async () => {
    expect((await query({ body: { id: 're_123', status: 'failed' } })).result.outcome).toBe('terminal_failure');
    vi.resetModules();
    expect((await query({ body: { id: 're_123', status: 'canceled' } })).result.outcome).toBe('terminal_failure');
  });
  it('pending → provider_pending', async () => {
    expect((await query({ body: { id: 're_123', status: 'pending' } })).result.outcome).toBe('provider_pending');
  });
  it('non-OK HTTP answer → transport_unknown, even if the body looks like success', async () => {
    const { result } = await query({ ...NOT_OK, status: 404 });
    expect(result).toEqual({ providerStatus: 'http_404', outcome: 'transport_unknown' });
  });
  it('unreadable body → transport_unknown', async () => {
    const { result } = await query({ unreadable: true });
    expect(result).toEqual({ providerStatus: 'unreadable_body', outcome: 'transport_unknown' });
  });
  it('mirrors the refund POST: no Stripe-Account header with or without connectAccountId', async () => {
    const withConnect = await query({ body: { id: 're_123', status: 'succeeded' } }, { connectAccountId: 'acct_connected_1' });
    expect(withConnect.calls[0].headers['Stripe-Account']).toBeUndefined();
    vi.resetModules();
    const without = await query({ body: { id: 're_123', status: 'succeeded' } });
    expect(without.calls[0].headers['Stripe-Account']).toBeUndefined();

    // The refund POST it mirrors also creates the refund on the platform account.
    vi.resetModules();
    const postCalls = stubFetch(() => ({ body: { id: 're_9', status: 'pending' } }));
    const { StripeGateway } = await import('@/lib/payments/stripe');
    await new StripeGateway().refundPayment({ gatewayReference: 'pi_1', amount: 5, currency: 'USD', connectAccountId: 'acct_connected_1' });
    expect(postCalls[0].url).toBe('https://api.stripe.com/v1/refunds');
    expect(postCalls[0].headers['Stripe-Account']).toBeUndefined();
  });
});

describe('Stripe refundPayment: an idempotency conflict is unknown, never a failure (refund fix PR 7a, Codex P1)', () => {
  async function send(reply: Reply) {
    vi.resetModules();
    stubFetch(() => reply);
    const { StripeGateway } = await import('@/lib/payments/stripe');
    return new StripeGateway().refundPayment({ gatewayReference: 'pi_1', amount: 5, currency: 'USD', idempotencyKey: 'refund-1' });
  }

  it('the same key with a different body (idempotency_error), or a key still in use (409): transport_unknown', async () => {
    const reused = await send({ status: 400, body: { error: { type: 'idempotency_error', message: 'Keys for idempotent requests can only be used with the same parameters' } } });
    expect(reused).toMatchObject({ success: false, outcome: 'transport_unknown' });
    const inUse = await send({ status: 409, body: { error: { type: 'invalid_request_error', code: 'idempotency_key_in_use' } } });
    expect(inUse).toMatchObject({ success: false, outcome: 'transport_unknown' });
  });

  it('any other explicit Stripe error is still a failure', async () => {
    const declined = await send({ status: 400, body: { error: { type: 'invalid_request_error', code: 'charge_already_refunded' } } });
    expect(declined).toMatchObject({ success: false, outcome: 'terminal_failure' });
  });
});

// ── Paystack ─────────────────────────────────────────────────────────────
describe('Paystack queryRefundStatus', () => {
  async function query(reply: Reply, opts?: { byoSecretKey?: string; connectAccountId?: string }) {
    const calls = stubFetch(() => reply);
    const { PaystackGateway } = await import('@/lib/payments/paystack');
    const result = await new PaystackGateway().queryRefundStatus('rf_1', opts);
    return { result, calls };
  }

  it('processed → terminal_success', async () => {
    const { result, calls } = await query({ body: { status: true, data: { id: 77, status: 'processed' } } });
    expect(result).toEqual({ providerStatus: 'processed', outcome: 'terminal_success', providerRefundId: '77' });
    expect(calls[0].url).toBe('https://api.paystack.co/refund/rf_1');
  });
  it('failed → terminal_failure', async () => {
    expect((await query({ body: { status: true, data: { id: 77, status: 'failed' } } })).result.outcome).toBe('terminal_failure');
  });
  it('pending / processing → provider_pending', async () => {
    expect((await query({ body: { status: true, data: { id: 77, status: 'pending' } } })).result.outcome).toBe('provider_pending');
    vi.resetModules();
    expect((await query({ body: { status: true, data: { id: 77, status: 'processing' } } })).result.outcome).toBe('provider_pending');
  });
  it('non-OK HTTP answer → transport_unknown, never pending by default', async () => {
    const { result } = await query({ ...NOT_OK, status: 401 });
    expect(result).toEqual({ providerStatus: 'http_401', outcome: 'transport_unknown' });
  });
  it('unreadable body → transport_unknown', async () => {
    expect((await query({ unreadable: true })).result).toEqual({ providerStatus: 'unreadable_body', outcome: 'transport_unknown' });
  });
  it('sends X-Connect-Account (as the refund POST does) only when connectAccountId is given', async () => {
    const withConnect = await query({ body: { status: true, data: { id: 1, status: 'processed' } } }, { connectAccountId: 'ACCT_conn_1' });
    expect(withConnect.calls[0].headers['X-Connect-Account']).toBe('ACCT_conn_1');
    vi.resetModules();
    const without = await query({ body: { status: true, data: { id: 1, status: 'processed' } } });
    expect(without.calls[0].headers['X-Connect-Account']).toBeUndefined();
  });
  it('keeps byoSecretKey handling: BYO key used when given, platform key otherwise', async () => {
    const byoKey = ['merchant', 'placeholder'].join('-');
    const byo = await query({ body: { status: true, data: { id: 1, status: 'processed' } } }, { byoSecretKey: byoKey });
    expect(byo.calls[0].headers.Authorization).toBe(`Bearer ${byoKey}`);
    vi.resetModules();
    const platform = await query({ body: { status: true, data: { id: 1, status: 'processed' } } });
    expect(platform.calls[0].headers.Authorization).toBe(`Bearer ${FAKE}`);
  });
});

// ── Flutterwave ──────────────────────────────────────────────────────────
describe('Flutterwave queryRefundStatus', () => {
  async function query(reply: Reply) {
    const calls = stubFetch(() => reply);
    const { FlutterwaveGateway } = await import('@/lib/payments/flutterwave');
    const result = await new FlutterwaveGateway().queryRefundStatus('5501');
    return { result, calls };
  }

  it('a "completed-*" status (bank transfer, momo, mpgs, offline, preauth) → terminal_success', async () => {
    const { result, calls } = await query({ body: { status: 'success', data: { id: 5501, status: 'completed-bank-transfer' } } });
    expect(result).toEqual({ providerStatus: 'completed-bank-transfer', outcome: 'terminal_success', providerRefundId: '5501' });
    expect(calls[0].url).toBe('https://api.flutterwave.com/v3/refunds/5501');
    for (const status of ['completed-momo', 'completed-mpgs', 'completed-offline', 'completed-preauth']) {
      expect((await query({ body: { status: 'success', data: { id: 5501, status } } })).result.outcome).toBe('terminal_success');
    }
  });
  it('plain "completed" (initiated, pending disbursement), "processing" and "pending-*" are still in progress; "succeeded" is not a Flutterwave status', async () => {
    for (const status of ['completed', 'processing', 'pending-momo', 'pending-bank-transfer', 'pending-mpgs', 'succeeded']) {
      expect((await query({ body: { status: 'success', data: { id: 5501, status } } })).result.outcome).toBe('provider_pending');
    }
  });
  it('failed → terminal_failure', async () => {
    expect((await query({ body: { status: 'success', data: { id: 5501, status: 'failed' } } })).result.outcome).toBe('terminal_failure');
  });
  it('pending → provider_pending', async () => {
    expect((await query({ body: { status: 'success', data: { id: 5501, status: 'pending' } } })).result.outcome).toBe('provider_pending');
  });
  it('non-OK HTTP answer → transport_unknown, never pending by default', async () => {
    expect((await query({ ...NOT_OK, status: 503 })).result).toEqual({ providerStatus: 'http_503', outcome: 'transport_unknown' });
  });
  it('unreadable body → transport_unknown', async () => {
    expect((await query({ unreadable: true })).result).toEqual({ providerStatus: 'unreadable_body', outcome: 'transport_unknown' });
  });
});

describe('Flutterwave refundPayment amount', () => {
  async function postedAmount(amount: number): Promise<unknown> {
    const calls = stubFetch((url) => url.includes('verify_by_reference')
      ? { body: { status: 'success', data: { id: 9001 } } }
      : { body: { status: 'success', data: { id: 5501 } } });
    const { FlutterwaveGateway } = await import('@/lib/payments/flutterwave');
    const result = await new FlutterwaveGateway().refundPayment({ gatewayReference: 'tx_ref_1', amount, currency: 'NGN' });
    expect(result.outcome).toBe('provider_pending');
    const post = calls.find(c => c.method === 'POST');
    expect(post?.url).toBe('https://api.flutterwave.com/v3/transactions/9001/refund');
    return (post?.body as Record<string, unknown>).amount;
  }

  it('sends the amount rounded to 2 decimals', async () => {
    expect(await postedAmount(0.1 + 0.2)).toBe(0.3); // 0.30000000000000004 unrounded
    vi.resetModules();
    expect(await postedAmount(12.3456)).toBe(12.35);
    vi.resetModules();
    expect(await postedAmount(1500)).toBe(1500);
  });
});

// ── PayPal ───────────────────────────────────────────────────────────────
describe('PayPal queryRefundStatus', () => {
  async function query(reply: Reply) {
    const calls = stubFetch((url) => url.endsWith('/v1/oauth2/token')
      ? { body: { access_token: 'tok-placeholder', expires_in: 3600 } }
      : reply);
    const { PayPalGateway } = await import('@/lib/payments/paypal');
    const result = await new PayPalGateway().queryRefundStatus('RF-1');
    return { result, calls };
  }

  it('COMPLETED → terminal_success', async () => {
    const { result, calls } = await query({ body: { id: 'RF-1', status: 'COMPLETED' } });
    expect(result).toEqual({ providerStatus: 'COMPLETED', outcome: 'terminal_success', providerRefundId: 'RF-1' });
    const get = calls.find(c => c.url.includes('/v2/payments/refunds/'));
    expect(get?.url).toBe('https://api-m.sandbox.paypal.com/v2/payments/refunds/RF-1');
    expect(get?.headers.Authorization).toBe('Bearer tok-placeholder');
  });
  it('FAILED → terminal_failure (was pending)', async () => {
    expect((await query({ body: { id: 'RF-1', status: 'FAILED' } })).result.outcome).toBe('terminal_failure');
  });
  it('CANCELLED → terminal_failure', async () => {
    expect((await query({ body: { id: 'RF-1', status: 'CANCELLED' } })).result.outcome).toBe('terminal_failure');
  });
  it('PENDING → provider_pending', async () => {
    expect((await query({ body: { id: 'RF-1', status: 'PENDING' } })).result.outcome).toBe('provider_pending');
  });
  it('non-OK HTTP answer → transport_unknown, never pending by default', async () => {
    expect((await query({ status: 404, body: { name: 'RESOURCE_NOT_FOUND' } })).result)
      .toEqual({ providerStatus: 'http_404', outcome: 'transport_unknown' });
  });
  it('unreadable body → transport_unknown', async () => {
    expect((await query({ unreadable: true })).result).toEqual({ providerStatus: 'unreadable_body', outcome: 'transport_unknown' });
  });
});

// ── Square ───────────────────────────────────────────────────────────────
describe('Square queryRefundStatus', () => {
  async function query(reply: Reply) {
    const calls = stubFetch(() => reply);
    const { SquareGateway } = await import('@/lib/payments/square');
    const result = await new SquareGateway().queryRefundStatus('sq_rf_1');
    return { result, calls };
  }

  it('COMPLETED → terminal_success', async () => {
    const { result, calls } = await query({ body: { refund: { id: 'sq_rf_1', status: 'COMPLETED' } } });
    expect(result).toEqual({ providerStatus: 'COMPLETED', outcome: 'terminal_success', providerRefundId: 'sq_rf_1' });
    expect(calls[0].url).toBe('https://connect.squareupsandbox.com/v2/refunds/sq_rf_1');
    expect(calls[0].headers['Square-Version']).toBe('2024-12-18');
  });
  it('FAILED / REJECTED → terminal_failure', async () => {
    expect((await query({ body: { refund: { id: 'sq_rf_1', status: 'FAILED' } } })).result.outcome).toBe('terminal_failure');
    vi.resetModules();
    expect((await query({ body: { refund: { id: 'sq_rf_1', status: 'REJECTED' } } })).result.outcome).toBe('terminal_failure');
  });
  it('PENDING → provider_pending', async () => {
    expect((await query({ body: { refund: { id: 'sq_rf_1', status: 'PENDING' } } })).result.outcome).toBe('provider_pending');
  });
  it('non-OK HTTP answer → transport_unknown, even if the body looks like success', async () => {
    expect((await query({ ...NOT_OK, status: 500 })).result).toEqual({ providerStatus: 'http_500', outcome: 'transport_unknown' });
  });
  it('unreadable body → transport_unknown', async () => {
    expect((await query({ unreadable: true })).result).toEqual({ providerStatus: 'unreadable_body', outcome: 'transport_unknown' });
  });
});

describe('M673 ordinary recovery provider emission boundary', () => {
  const stripeProof={id:'pi_recovery',amount:5000,currency:'usd',transfer_data:{destination:'acct_recovery'}};
  const stripeAnswer={id:'re_recovery',amount:1000,currency:'usd',payment_intent:'pi_recovery',status:'succeeded'};
  async function stripe(guard:()=>Promise<number|null>, answer=stripeAnswer) {
    const calls=stubFetch(url=>url.endsWith('/payment_intents/pi_recovery')?{body:stripeProof}:{body:answer});
    const {StripeGateway}=await import('@/lib/payments/stripe');
    const outcome=await new StripeGateway().refundPayment({gatewayReference:'pi_recovery',currency:'USD',amount:10,idempotencyKey:'synthetic-refund-id',
      recovery:{paymentAmount:50,destination:'acct_recovery',authorizePost:guard}});
    return {outcome,calls};
  }
  it('checks the destination-charge proof, authorizes immediately before POST, and keeps the platform refund and original key',async()=>{
    const guard=vi.fn(async()=>performance.now()+60_000);
    const {outcome,calls}=await stripe(guard);
    expect(outcome).toMatchObject({outcome:'terminal_success',providerRefundId:'re_recovery'});
    expect(guard).toHaveBeenCalledTimes(1);
    expect(calls.map(c=>c.method)).toEqual(['GET','POST']);
    expect(calls[1].headers['Idempotency-Key']).toBe('synthetic-refund-id');
    expect(calls[1].headers['Stripe-Account']).toBeUndefined();
  });
  it('refuses a late guard acknowledgment or changed runtime provider key before the POST',async()=>{
    const late=await stripe(async()=>performance.now()+19_000);
    expect(late.outcome.outcome).toBe('transport_unknown');expect(late.calls.map(c=>c.method)).toEqual(['GET']);
    const changed=await stripe(async()=>{process.env.STRIPE_SECRET_KEY=['different','fake','key'].join('-');return performance.now()+60_000;});
    expect(changed.outcome.outcome).toBe('transport_unknown');expect(changed.calls.map(c=>c.method)).toEqual(['GET']);
  });
  it('refuses mismatched provider response amount even after the permitted send',async()=>{
    const {outcome,calls}=await stripe(async()=>performance.now()+60_000,{...stripeAnswer,amount:2000});
    expect(calls.map(c=>c.method)).toEqual(['GET','POST']);expect(outcome.outcome).toBe('transport_unknown');
    expect(outcome.providerRefundId).toBeUndefined();
  });
  it('PayPal checks capture identity and final access-token acquisition before authorizing the same-key POST',async()=>{
    const events:string[]=[];let wall=Date.now();const clock=vi.spyOn(Date,'now').mockImplementation(()=>wall);
    try {
      const calls=stubFetch(url=>{
        if(url.endsWith('/oauth2/token')) {events.push('auth');return {body:{access_token:'synthetic-token',expires_in:3600}};}
        if(url.endsWith('/checkout/orders/ORDER-1')) {events.push('capture-read');wall+=3700_000;return {body:{id:'ORDER-1',purchase_units:[{payments:{captures:[{id:'CAPTURE-1',amount:{value:'50.00',currency_code:'USD'}}]}}]}};}
        events.push('refund-post');return {body:{id:'REFUND-1',status:'COMPLETED',amount:{value:'10.00',currency_code:'USD'}}};
      });
      const {PayPalGateway}=await import('@/lib/payments/paypal');
      const result=await new PayPalGateway().refundPayment({gatewayReference:'ORDER-1',currency:'USD',amount:10,idempotencyKey:'synthetic-refund-id',
        recovery:{paymentAmount:50,destination:null,authorizePost:async()=>{events.push('guard');return performance.now()+60_000;}}});
      expect(events).toEqual(['auth','capture-read','auth','guard','refund-post']);
      expect(result).toMatchObject({outcome:'terminal_success',providerRefundId:'REFUND-1'});
      expect(calls.at(-1)?.url).toMatch(/CAPTURE-1\/refund$/);expect(calls.at(-1)?.headers['PayPal-Request-Id']).toBe('synthetic-refund-id');
    }finally{clock.mockRestore();}
  });
  it('PayPal final denial emits no refund POST',async()=>{
    const calls=stubFetch(url=>url.endsWith('/oauth2/token')?{body:{access_token:'synthetic-token',expires_in:3600}}:
      {body:{id:'ORDER-1',purchase_units:[{payments:{captures:[{id:'CAPTURE-1',amount:{value:'50.00',currency_code:'USD'}}]}}]}});
    const {PayPalGateway}=await import('@/lib/payments/paypal');
    const result=await new PayPalGateway().refundPayment({gatewayReference:'ORDER-1',currency:'USD',amount:10,idempotencyKey:'synthetic-refund-id',
      recovery:{paymentAmount:50,destination:null,authorizePost:async()=>null}});
    expect(result.outcome).toBe('transport_unknown');expect(calls.filter(c=>c.url.endsWith('/refund'))).toEqual([]);
  });
});
