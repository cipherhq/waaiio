/**
 * Every bot campaign payment gets its campaign_donations record.
 *
 * With fee policy v1 the checkout creates the payment row before the provider
 * call and returns before the legacy donation insert. The donation record must
 * therefore be created on that row before dispatch, or the paid donation can
 * never be applied to the campaign.
 *
 * Real initializePayment and PaystackGateway. Only the database, provider HTTP
 * and gateway/platform settings are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 30_000 });
type Row = Record<string, any>;
const quiet = { error: vi.fn(), warn: vi.fn(), debug: vi.fn(), info: vi.fn(), withContext: () => quiet } as any;

let feePolicy: boolean;
let payments: Row[];
let donationInserts: Row[];
let events: string[];
let intentResult: { data: unknown; error: unknown };
let rpcCalls: Array<{ name: string; args: Row }>;

function matches(row: Row, filters: Array<[string, unknown]>) {
  return filters.every(([k, v]) => !(k in row) || row[k] === v);
}

function db() {
  const from = (table: string) => {
    let op = 'select'; let payload: any; const filters: Array<[string, unknown]> = [];
    const run = (terminal: string) => {
      if (table === 'payments') {
        if (op === 'insert') {
          const row = { id: payload.id ?? crypto.randomUUID(), ...payload };
          payments.push(row);
          return { data: terminal === 'list' ? [row] : row, error: null };
        }
        const rows = payments.filter(r => matches(r, filters));
        if (op === 'update') rows.forEach(r => Object.assign(r, payload));
        return { data: terminal === 'list' ? rows : rows[0] ?? null, error: null };
      }
      if (table === 'campaign_donations' && op === 'insert') {
        donationInserts.push(payload);
        events.push('legacy-donation-insert');
        return { data: null, error: null };
      }
      if (table === 'businesses') return { data: { payout_mode: 'platform_managed', subscription_tier: 'free', trial_ends_at: null, custom_fee_percentage: null, custom_fee_flat: null, reseller_id: null, payment_channels: null, country_code: 'NG' }, error: null };
      if (table === 'platform_config_versions') return { data: { id: 'cfg', config_snapshot: { fee_policy_enabled: feePolicy, pricing_tiers: { free: { feePercentage: 3, feeFlat: 0 } } } }, error: null };
      return { data: null, error: null };
    };
    const q: any = {};
    for (const m of ['select', 'neq', 'not', 'in', 'is', 'like', 'order', 'limit', 'lte', 'gte', 'lt', 'gt', 'or', 'contains']) q[m] = () => q;
    q.eq = (k: string, v: unknown) => { filters.push([k, v]); return q; };
    q.insert = (p: any) => { op = 'insert'; payload = p; return q; };
    q.update = (p: any) => { op = 'update'; payload = p; return q; };
    q.single = async () => run('single');
    q.maybeSingle = async () => run('single');
    q.then = (res: any, rej: any) => Promise.resolve(run('list')).then(res, rej);
    return q;
  };
  const rpc = async (name: string, args: Row) => {
    rpcCalls.push({ name, args });
    if (name === 'ensure_campaign_donation_intent_for_payment') { events.push('donation-intent'); return intentResult; }
    if (name === 'reserve_merchant_tax_payment_980') return { data: { taxable: false }, error: null };
    return { data: null, error: null };
  };
  return { from, rpc } as any;
}

beforeEach(() => {
  vi.resetModules();
  process.env['PAYSTACK_' + 'SECRET_KEY'] = ['fake', 'platform', 'key'].join('-');
  process.env.TOKEN_ENCRYPTION_KEY = 'c'.repeat(64);
  process.env.NEXT_PUBLIC_APP_URL = 'https://www.waaiio.com';
  feePolicy = true; payments = []; donationInserts = []; events = []; rpcCalls = [];
  intentResult = { data: { created: true, donation_id: 'don-1', already_existed: false }, error: null };
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body || '{}'));
    events.push('provider-call');
    return { ok: true, status: 200, json: async () => ({ status: true, data: { status: 'success', authorization_url: 'https://checkout.paystack.com/x', reference: body.reference, access_code: 'ac' } }) } as any;
  }));
  vi.doMock('@/lib/logger', () => ({ logger: quiet }));
  vi.doMock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
  vi.doMock('@/lib/trial-status', () => ({ resolveTrialStatus: async () => false }));
  vi.doMock('@/lib/payments/tax-authority', () => ({
    reserveTaxPayment: async () => null, openTaxCheckout: async () => null, confirmTaxPaymentFailure: async () => true,
    validatePinnedTaxFee: () => null,
  }));
  vi.doMock('@/lib/payments/gateway-resolver', () => ({
    resolveBusinessGateway: async () => ({ gateway: 'paystack', currency: 'NGN' }),
    resolveCountryGateway: async () => ({ gateway: 'paystack', currency: 'NGN' }),
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

/** The exact options the bot crowdfunding step sends (crowdfunding.flow.ts): no web attempt key. */
async function botDonation(extra: Row = {}) {
  const { initializePayment } = await import('@/lib/bot/flows/shared/payment');
  return initializePayment(db(), {
    userId: 'u1', amount: 10000, referenceCode: 'DON-BOT1', businessName: 'Shop', phone: '2348012345678',
    countryCode: 'NG', businessId: 'biz', campaignId: 'camp-1', donorName: 'Ada',
    inboundChannelId: 'chan-1', confirmationOrigin: 'whatsapp', transactionCategory: 'giving', ...extra,
  } as never);
}

describe('bot campaign checkout records the donation on every fee-policy path', () => {
  it('fee policy v1: creates the donation record on the payment row before the provider is called', async () => {
    const result = await botDonation();
    expect(result?.url).toBeTruthy();
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ campaign_id: 'camp-1', fee_policy_version: 1 });
    const intents = rpcCalls.filter(c => c.name === 'ensure_campaign_donation_intent_for_payment');
    expect(intents).toHaveLength(1);
    expect(intents[0].args).toEqual({
      p_payment_id: payments[0].id, p_donor_phone: '+2348012345678', p_donor_name: 'Ada', p_reference_code: 'DON-BOT1',
    });
    expect(events.indexOf('donation-intent')).toBeLessThan(events.indexOf('provider-call'));
    expect(donationInserts).toHaveLength(0);
  });

  it('fee policy v1: no provider call and no link when the donation record cannot be created', async () => {
    intentResult = { data: null, error: { message: 'boom' } };
    expect(await botDonation()).toBeNull();
    expect(events).not.toContain('provider-call');
    expect(payments[0].provider_init_state).toBe('pre_dispatch');
  });

  it('fee policy v1: a donor phone that is not E.164 fails closed before the provider', async () => {
    expect(await botDonation({ phone: 'not-a-phone' })).toBeNull();
    expect(rpcCalls.some(c => c.name === 'ensure_campaign_donation_intent_for_payment')).toBe(false);
    expect(events).not.toContain('provider-call');
  });

  it('fee policy off: the legacy donation insert still runs and the intent RPC is not used', async () => {
    feePolicy = false;
    const result = await botDonation();
    expect(result?.url).toBeTruthy();
    expect(rpcCalls.some(c => c.name === 'ensure_campaign_donation_intent_for_payment')).toBe(false);
    expect(donationInserts).toHaveLength(1);
    expect(donationInserts[0]).toMatchObject({ campaign_id: 'camp-1', donor_phone: '+2348012345678', status: 'pending', reference_code: 'DON-BOT1' });
  });

  it('fee policy v1, non-campaign checkout: no donation record is created', async () => {
    const result = await botDonation({ campaignId: undefined, bookingId: 'b1', transactionCategory: 'scheduling' });
    expect(result?.url).toBeTruthy();
    expect(rpcCalls.some(c => c.name === 'ensure_campaign_donation_intent_for_payment')).toBe(false);
  });
});
