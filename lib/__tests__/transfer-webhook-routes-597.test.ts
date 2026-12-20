/**
 * #597: Real signed Paystack/Stripe webhook POST tests.
 * Imports production Next.js handlers with a coherent Supabase/RPC mock.
 * No provider API requests or database writes are made by these tests.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createHmac } from 'crypto';

type Options = {
  status?: string;
  claimReason?: string;
  completeOk?: boolean;
  noPayout?: boolean;
  lookupError?: boolean;
  /** The svc_apply_*_transfer_status RPC returns a database error. */
  updateError?: boolean;
  /** Force the svc_apply_*_transfer_status result (e.g. 'conflict', 'not_found'). */
  svcResult?: string;
};

const PRE_TERMINAL = ['approved', 'processing', 'review_required', 'pending'];

/**
 * Refund fix PR 4: the webhooks no longer UPDATE business_payouts; they call
 * svc_apply_paystack_transfer_status / svc_apply_stripe_transfer_status, which
 * apply the same transitions under the shop lock (M571). This stand-in mirrors
 * those functions' transitions so the route's mapping of each result is
 * exercised end to end; the SQL itself is proven against PostgreSQL elsewhere.
 */
function applyPaystack(status: string, event: string, reason: string | null) {
  if (!['transfer.success', 'transfer.failed', 'transfer.reversed'].includes(event)) return { result: 'skipped' };
  if (event === 'transfer.success' || event === 'transfer.failed') {
    if (status === 'paid' || status === 'failed') return { result: 'skipped' };
    if (!PRE_TERMINAL.includes(status)) return { result: 'conflict', current_status: status };
    return event === 'transfer.success'
      ? { result: 'applied', patch: { status: 'paid', paid_at: 'now' } }
      : { result: 'applied', patch: { status: 'failed', flags: [reason ?? 'Transfer failed'] } };
  }
  if (status === 'failed') return { result: 'skipped' };
  if (!['paid', ...PRE_TERMINAL].includes(status)) return { result: 'conflict', current_status: status };
  return { result: 'applied', patch: { status: 'failed', flags: ['Reversed: ' + (reason ?? 'Transfer reversed')] } };
}

function applyStripe(status: string, amount: number | null, amountReversed: number | null, reversed: boolean | null) {
  const valid = amount !== null && amountReversed !== null && amount > 0 && amountReversed > 0 && amountReversed <= amount;
  const full = valid && reversed === true && amountReversed === amount;
  const partial = valid && reversed === false && amountReversed! < amount!;
  const reason = full ? 'Stripe transfer fully reversed; review payout liabilities and historical paid_at'
    : partial ? 'Stripe transfer partially reversed; amount requires financial reconciliation'
      : 'Stripe transfer reversal amount unverified; manual financial review required';
  if (status === 'failed' || (status === 'review_required' && !full)) return { result: 'skipped' };
  if (!['paid', 'approved', 'processing', 'pending'].includes(status) && !(full && status === 'review_required')) {
    return { result: 'conflict', current_status: status };
  }
  return { result: 'applied', issue_reason: reason, patch: { status: full ? 'failed' : 'review_required', flags: [reason] } };
}

function configureDatabase(options: Options = {}) {
  const state = {
    status: options.status ?? 'processing',
    updates: [] as Array<Record<string, unknown>>,
    rpcCalls: [] as string[],
    svcArgs: [] as Array<Record<string, unknown>>,
    /** Direct UPDATEs of business_payouts by the route — must stay empty. */
    directUpdates: [] as Array<Record<string, unknown>>,
  };

  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    state.rpcCalls.push(name);
    if (name === 'claim_webhook_event') {
      if (options.claimReason) return { data: { claimed: false, reason: options.claimReason }, error: null };
      return { data: { claimed: true, claim_token: 'fencing-token' }, error: null };
    }
    if (name === 'complete_webhook_event') return { data: options.completeOk !== false, error: null };
    if (name === 'fail_webhook_event') return { data: true, error: null };
    if (name === 'svc_apply_paystack_transfer_status' || name === 'svc_apply_stripe_transfer_status') {
      state.svcArgs.push(args);
      if (options.updateError) return { data: null, error: { message: 'DB update unavailable' } };
      if (options.svcResult) return { data: { result: options.svcResult }, error: null };
      const out: { result: string; issue_reason?: string; patch?: Record<string, unknown>; current_status?: string } =
        name === 'svc_apply_paystack_transfer_status'
          ? applyPaystack(state.status, String(args.p_event), (args.p_reason as string | null) ?? null)
          : applyStripe(state.status, args.p_amount as number | null, args.p_amount_reversed as number | null, args.p_reversed as boolean | null);
      if (out.patch) { state.status = String(out.patch.status); state.updates.push(out.patch); }
      const { patch: _patch, ...data } = out;
      return { data, error: null };
    }
    throw new Error('Unexpected RPC: ' + name);
  });

  const from = vi.fn((table: string) => {
    if (table === 'business_payouts') {
      let transferRef: string | null = null;
      const chain = {
        select: vi.fn(() => chain),
        eq: vi.fn((field: string, value: string) => {
          if (field === 'gateway_transfer_code') transferRef = value;
          return chain;
        }),
        in: vi.fn(() => chain),
        update: vi.fn((next: Record<string, unknown>) => {
          state.directUpdates.push(next);
          return chain;
        }),
        maybeSingle: vi.fn(async () => {
          if (options.lookupError) return { data: null, error: { code: '42703', message: 'DB lookup failure' } };
          if (options.noPayout || !['tr_test123', 'TRF_test123'].includes(transferRef || '')) {
            return { data: null, error: null };
          }
          return { data: {
            id: 'payout-1', business_id: 'business-1', net_amount: 100,
            status: state.status,
          }, error: null };
        }),
      };
      return chain;
    }

    return {
      select: () => ({ eq: () => ({
        single: async () => ({ data: null, error: null }),
      }) }),
    };
  });

  vi.doMock('@/lib/supabase/service', () => ({
    createServiceClient: () => ({ from, rpc }),
  }));
  vi.doMock('@/lib/logger', () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
  }));
  vi.doMock('@sentry/nextjs', () => ({ captureException: vi.fn() }));

  return { state, rpc, from };
}

function stripeBody(type: string, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    id: 'evt_webhook_test',
    type,
    data: { object: {
      id: 'tr_test123', object: 'transfer', amount: 10000,
      amount_reversed: 0, reversed: false, currency: 'usd',
      destination: 'acct_test',
      ...overrides,
    } },
  });
}

async function stripePost(body: string, validSignature = true, t = Math.floor(Date.now() / 1000).toString(), multipleSignatures = false) {
  const hash = createHmac('sha256', process.env.STRIPE_PAYOUT_WEBHOOK_SECRET!)
    .update(t + '.' + body).digest('hex');
  const signature = validSignature ? 't=' + t + (multipleSignatures ? ',v1=invalid' : '') + ',v1=' + hash : 't=' + t + ',v1=invalid';
  const { POST } = await import('@/app/api/webhooks/stripe-transfer/route');
  return POST(new NextRequest('http://localhost:3000/api/webhooks/stripe-transfer', {
    method: 'POST', body, headers: { 'stripe-signature': signature },
  }));
}

async function paystackPost(event: string, validSignature = true, extra: Record<string, unknown> = {}) {
  const body = JSON.stringify({ event, data: { transfer_code: 'TRF_test123', ...extra } });
  const signature = createHmac('sha512', process.env.PAYSTACK_SECRET_KEY!)
    .update(body).digest('hex');
  const { POST } = await import('@/app/api/webhooks/paystack-transfer/route');
  return POST(new NextRequest('http://localhost:3000/api/webhooks/paystack-transfer', {
    method: 'POST', body,
    headers: { 'x-paystack-signature': validSignature ? signature : 'not-valid' },
  }));
}

describe('#597: signed production transfer webhook route processing', () => {
  beforeEach(() => {
    vi.resetModules();
    process.env.STRIPE_PAYOUT_WEBHOOK_SECRET = 'whsec_route_test_only';
    process.env.PAYSTACK_SECRET_KEY = 'paystack_route_test_only';
  });
  afterEach(() => {
    delete process.env.STRIPE_PAYOUT_WEBHOOK_SECRET;
    delete process.env.PAYSTACK_SECRET_KEY;
    vi.doUnmock('@/lib/supabase/service');
    vi.doUnmock('@/lib/logger');
    vi.doUnmock('@sentry/nextjs');
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it.each([-600, 600])('Stripe rejects signed transfers outside the time window (%i seconds)', async (offset) => {
    const db = configureDatabase();
    const timestamp = String(Math.floor(Date.now() / 1000) + offset);
    const res = await stripePost(stripeBody('transfer.created'), true, timestamp);
    expect(res.status).toBe(401);
    expect(db.state.rpcCalls).toHaveLength(0);
    expect(db.from).not.toHaveBeenCalled();
  });

  it('Stripe rejects signed transfers with a malformed timestamp before claim', async () => {
    const db = configureDatabase();
    const res = await stripePost(stripeBody('transfer.created'), true, 'invalid');
    expect(res.status).toBe(401);
    expect(db.state.rpcCalls).toHaveLength(0);
    expect(db.from).not.toHaveBeenCalled();
  });

  it('Stripe accepts a fresh signature for an old transfer event with another invalid signature', async () => {
    const db = configureDatabase({ claimReason: 'already_completed' });
    const payload = JSON.stringify({ ...JSON.parse(stripeBody('transfer.created')), created: 1 });
    const res = await stripePost(payload, true, undefined, true);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ received: true, reason: 'already_completed' });
    expect(db.state.rpcCalls).toEqual(['claim_webhook_event']);
    expect(db.state.updates).toHaveLength(0);
  });

  it('Stripe transfer.created is acknowledged without a false paid transition', async () => {
    const db = configureDatabase();
    const res = await stripePost(stripeBody('transfer.created'));
    expect(res.status).toBe(200);
    expect(db.state.status).toBe('processing');
    expect(db.state.updates).toHaveLength(0);
    expect(db.state.rpcCalls).toContain('complete_webhook_event');
  });

  it('Stripe transfer.updated with fabricated paid status never certifies bank payout', async () => {
    const db = configureDatabase();
    const res = await stripePost(stripeBody('transfer.updated', { status: 'paid' }));
    expect(res.status).toBe(200);
    expect(db.state.status).toBe('processing');
    expect(db.state.updates).toHaveLength(0);
  });

  it('Stripe full reversal transitions prior paid payout to failed', async () => {
    const db = configureDatabase({ status: 'paid' });
    const res = await stripePost(stripeBody('transfer.reversed', {
      amount_reversed: 10000, reversed: true,
    }));
    expect(res.status).toBe(200);
    expect(db.state.status).toBe('failed');
    expect(db.state.updates[0].flags).toEqual(expect.arrayContaining([
      expect.stringContaining('fully reversed'),
    ]));
    expect(db.state.svcArgs).toEqual([{ p_payout_id: 'payout-1', p_amount: 10000, p_amount_reversed: 10000, p_reversed: true }]);
    expect(db.state.directUpdates).toEqual([]);
    expect(db.state.rpcCalls).toContain('complete_webhook_event');
  });

  it('Stripe partial reversal quarantines paid payout, never marks entire amount failed', async () => {
    const db = configureDatabase({ status: 'paid' });
    const res = await stripePost(stripeBody('transfer.reversed', {
      amount_reversed: 2000, reversed: false,
    }));
    expect(res.status).toBe(200);
    expect(db.state.status).toBe('review_required');
    expect(db.state.updates[0].flags).toEqual(expect.arrayContaining([
      expect.stringContaining('partially reversed'),
    ]));
    expect(db.state.svcArgs).toEqual([{ p_payout_id: 'payout-1', p_amount: 10000, p_amount_reversed: 2000, p_reversed: false }]);
    expect(db.state.directUpdates).toEqual([]);
  });

  it('Stripe incomplete reversal amount holds for review instead of full failure', async () => {
    const db = configureDatabase({ status: 'paid' });
    const res = await stripePost(stripeBody('transfer.reversed', {
      amount_reversed: undefined, reversed: false,
    }));
    expect(res.status).toBe(200);
    expect(db.state.status).toBe('review_required');
    // A missing amount is passed as null, never guessed.
    expect(db.state.svcArgs).toEqual([{ p_payout_id: 'payout-1', p_amount: 10000, p_amount_reversed: null, p_reversed: false }]);
  });

  it('Stripe non-integer amounts and non-boolean reversed are passed as null (held for review)', async () => {
    const db = configureDatabase({ status: 'paid' });
    const res = await stripePost(stripeBody('transfer.reversed', {
      amount: 100.5, amount_reversed: '10000', reversed: 'true',
    }));
    expect(res.status).toBe(200);
    expect(db.state.svcArgs).toEqual([{ p_payout_id: 'payout-1', p_amount: null, p_amount_reversed: null, p_reversed: null }]);
    expect(db.state.status).toBe('review_required');
  });

  it('Stripe reversal on an already failed payout is skipped: 200, claim completed, no change', async () => {
    const db = configureDatabase({ status: 'failed' });
    const res = await stripePost(stripeBody('transfer.reversed', { amount_reversed: 10000, reversed: true }));
    expect(res.status).toBe(200);
    expect((await res.json()).already_terminal).toBe(true);
    expect(db.state.updates).toHaveLength(0);
    expect(db.state.rpcCalls).toContain('complete_webhook_event');
  });

  it.each([['conflict'], ['not_found']])('Stripe status function result %s is retryable: 500, claim failed', async (svcResult) => {
    const db = configureDatabase({ status: 'paid', svcResult });
    const res = await stripePost(stripeBody('transfer.reversed', { amount_reversed: 10000, reversed: true }));
    expect(res.status).toBe(500);
    expect(db.state.rpcCalls).toContain('fail_webhook_event');
    expect(db.state.rpcCalls).not.toContain('complete_webhook_event');
  });

  it('Stripe status function DB error is retryable: 500, claim failed', async () => {
    const db = configureDatabase({ status: 'paid', updateError: true });
    const res = await stripePost(stripeBody('transfer.reversed', { amount_reversed: 10000, reversed: true }));
    expect(res.status).toBe(500);
    expect(db.state.rpcCalls).toContain('fail_webhook_event');
    expect(db.state.rpcCalls).not.toContain('complete_webhook_event');
  });

  it('Stripe invalid HMAC signature returns 401 before claim', async () => {
    const db = configureDatabase();
    const res = await stripePost(stripeBody('transfer.reversed'), false);
    expect(res.status).toBe(401);
    expect(db.state.rpcCalls).toHaveLength(0);
  });

  it('Stripe rejects non-Transfer objects without claim', async () => {
    const db = configureDatabase();
    const res = await stripePost(stripeBody('transfer.created', { object: 'payout' }));
    expect(res.status).toBe(400);
    expect(db.state.rpcCalls).toHaveLength(0);
  });

  it('Stripe ignores unrelated payout.paid object, not a connected Transfer', async () => {
    const db = configureDatabase();
    const res = await stripePost(stripeBody('payout.paid', { object: 'payout', id: 'po_wrong' }));
    expect(res.status).toBe(200);
    expect(db.state.rpcCalls).toHaveLength(0);
    expect(db.state.updates).toHaveLength(0);
  });

  it('Stripe missing payout is retryable and marks claim failed', async () => {
    const db = configureDatabase({ noPayout: true });
    const res = await stripePost(stripeBody('transfer.reversed'));
    expect(res.status).toBe(500);
    expect(db.state.rpcCalls).toContain('fail_webhook_event');
    expect(db.state.rpcCalls).not.toContain('complete_webhook_event');
  });

  it('Stripe lookup SQL error is retryable, never ACKs completion', async () => {
    const db = configureDatabase({ lookupError: true });
    const res = await stripePost(stripeBody('transfer.reversed'));
    expect(res.status).toBe(500);
    expect(db.state.rpcCalls).toContain('fail_webhook_event');
    expect(db.state.rpcCalls).not.toContain('complete_webhook_event');
  });

  it('Stripe active claim returns 503 instead of suppressing retry', async () => {
    const db = configureDatabase({ claimReason: 'active_processing' });
    const res = await stripePost(stripeBody('transfer.reversed'));
    expect(res.status).toBe(503);
    expect(db.state.updates).toHaveLength(0);
  });

  it('Stripe already-completed claim returns 200 without double processing', async () => {
    const db = configureDatabase({ claimReason: 'already_completed' });
    const res = await stripePost(stripeBody('transfer.reversed'));
    expect(res.status).toBe(200);
    expect(db.state.updates).toHaveLength(0);
  });

  it('Stripe complete RPC false does not return 200', async () => {
    const db = configureDatabase({ completeOk: false });
    const res = await stripePost(stripeBody('transfer.created'));
    expect(res.status).toBe(500);
    expect(db.state.status).toBe('processing');
  });

  it('Paystack signed transfer.success updates real handler payout to paid', async () => {
    const db = configureDatabase();
    const res = await paystackPost('transfer.success');
    expect(res.status).toBe(200);
    expect(db.state.status).toBe('paid');
    expect(db.state.rpcCalls).toContain('complete_webhook_event');
    expect(db.state.svcArgs).toEqual([{ p_payout_id: 'payout-1', p_event: 'transfer.success', p_reason: null }]);
    expect(db.state.directUpdates).toEqual([]);
  });

  it('Paystack signed reversal after paid transitions to failed', async () => {
    const db = configureDatabase({ status: 'paid' });
    const res = await paystackPost('transfer.reversed');
    expect(res.status).toBe(200);
    expect(db.state.status).toBe('failed');
    expect(db.state.svcArgs).toEqual([{ p_payout_id: 'payout-1', p_event: 'transfer.reversed', p_reason: 'Transfer reversed' }]);
    expect(db.state.updates[0].flags).toEqual(['Reversed: Transfer reversed']);
    expect(db.state.directUpdates).toEqual([]);
  });

  it('Paystack transfer.failed passes the provider reason (reason, then gateway_response, then default)', async () => {
    let db = configureDatabase();
    expect((await paystackPost('transfer.failed', true, { reason: 'Account closed', gateway_response: 'gw' })).status).toBe(200);
    expect(db.state.svcArgs).toEqual([{ p_payout_id: 'payout-1', p_event: 'transfer.failed', p_reason: 'Account closed' }]);
    expect(db.state.status).toBe('failed');
    vi.resetModules();
    db = configureDatabase();
    expect((await paystackPost('transfer.failed', true, { gateway_response: 'Bank declined' })).status).toBe(200);
    expect(db.state.svcArgs[0].p_reason).toBe('Bank declined');
    vi.resetModules();
    db = configureDatabase();
    expect((await paystackPost('transfer.failed')).status).toBe(200);
    expect(db.state.svcArgs[0].p_reason).toBe('Transfer failed');
  });

  it('Paystack success on an already paid payout is skipped: 200 already_terminal, claim completed', async () => {
    const db = configureDatabase({ status: 'paid' });
    const res = await paystackPost('transfer.success');
    expect(res.status).toBe(200);
    expect((await res.json()).already_terminal).toBe(true);
    expect(db.state.updates).toHaveLength(0);
    expect(db.state.rpcCalls).toContain('complete_webhook_event');
  });

  it.each([['conflict'], ['not_found']])('Paystack status function result %s is retryable: 500, claim failed', async (svcResult) => {
    const db = configureDatabase({ svcResult });
    const res = await paystackPost('transfer.success');
    expect(res.status).toBe(500);
    expect(db.state.rpcCalls).toContain('fail_webhook_event');
    expect(db.state.rpcCalls).not.toContain('complete_webhook_event');
  });

  it('Paystack status function DB error is retryable: 500, claim failed', async () => {
    const db = configureDatabase({ updateError: true });
    const res = await paystackPost('transfer.success');
    expect(res.status).toBe(500);
    expect(db.state.rpcCalls).toContain('fail_webhook_event');
    expect(db.state.rpcCalls).not.toContain('complete_webhook_event');
  });

  it('Paystack rejects forged signature before money state change', async () => {
    const db = configureDatabase();
    const res = await paystackPost('transfer.success', false);
    expect(res.status).toBe(401);
    expect(db.state.rpcCalls).toHaveLength(0);
  });
});
