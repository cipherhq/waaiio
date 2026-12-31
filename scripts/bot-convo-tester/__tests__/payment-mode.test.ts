/** #1665 r7 S7, F10: the staging run's hosted test checkout (scripts/bot-convo-tester/checkout.ts). */
import { describe, expect, it, vi } from 'vitest';
import type { Browser } from '@playwright/test';
import { createCheckoutPayer, decideCheckoutRequest, newestCheckoutLink, paystackEvidence } from '../checkout';
import type { CapturedReply } from '../types';

const reply = (text: string, seq = 1): CapturedReply => ({ seq, type: 'buttons', text });
const STRIPE = 'https://checkout.stripe.com/c/pay/cs_test_a1B2c3#fidkdWxOYHwnPyd1blpxYHZx';
const PAYSTACK = 'https://checkout.paystack.com/abc123xyz';

/** A browser stand-in that records what is typed; Paystack's API traffic is replayed on page load. */
function fakeBrowser(paystackTraffic: string[] = []) {
  const typed: Array<[string, string]> = [];
  const waited: string[] = [];
  const handlers: Record<string, Array<(x: unknown) => void>> = {};
  const loc = (name: string) => {
    const l = {
      fill: async (v: string) => { typed.push([name, v]); },
      click: async () => {},
      waitFor: async () => { waited.push(name); },
      isVisible: async () => false,
      first: () => l,
    };
    return l;
  };
  const page = {
    on: (ev: string, cb: (x: unknown) => void) => { (handlers[ev] ??= []).push(cb); },
    goto: async (url: string) => {
      waited.push(`goto ${new URL(url).hostname}`);
      for (const body of paystackTraffic) {
        for (const h of handlers.response ?? []) h({ url: () => 'https://api.paystack.co/checkout/request_inline', text: async () => body });
      }
    },
    getByTestId: (id: string) => loc(`testid:${id}`),
    locator: (sel: string) => loc(sel),
    getByText: (re: RegExp) => loc(`text:${re.source}`),
    getByLabel: (re: RegExp) => loc(`label:${re.source}`),
    getByRole: (role: string) => loc(`role:${role}`),
    waitForURL: async () => { waited.push('left the checkout'); },
    waitForTimeout: async () => {},
  };
  const ctx = { route: async () => {}, newPage: async () => page, close: vi.fn(async () => {}) };
  const browser = { newContext: async () => ctx, close: vi.fn(async () => {}) };
  return { launch: vi.fn(async () => browser as unknown as Browser), typed, waited, ctx, browser };
}

describe('newestCheckoutLink', () => {
  it('finds the newest Stripe or Paystack checkout link, without trailing markdown', () => {
    expect(newestCheckoutLink([reply(`Pay here 👇\n${STRIPE}*`)])).toEqual({ provider: 'stripe', url: STRIPE });
    expect(newestCheckoutLink([reply(`old ${STRIPE}`), reply(`new ${PAYSTACK}.`, 2)])).toEqual({ provider: 'paystack', url: PAYSTACK });
  });

  it('never returns another host, a look-alike, plain http or a non-checkout path', () => {
    for (const t of ['https://checkout.stripe.com.evil.example/c/pay/cs_test_1', 'http://checkout.stripe.com/c/pay/cs_test_1',
      'https://checkout.stripe.com/other/cs_test_1', 'https://pay.example.com/checkout.stripe.com/c/pay/cs_test_1x', 'no link here']) {
      expect(newestCheckoutLink([reply(t)]), t).toBeNull();
    }
  });
});

describe('decideCheckoutRequest', () => {
  it('aborts production Waaiio, allows staging and the provider, and lets other hosts only read', () => {
    for (const p of ['stripe', 'paystack'] as const) {
      expect(decideCheckoutRequest(p, 'GET', 'https://www.waaiio.com/x')).toBe('abort-production');
      expect(decideCheckoutRequest(p, 'POST', 'https://staging.waaiio.com/api/x')).toBe('allow');
      expect(decideCheckoutRequest(p, 'POST', 'https://tracker.example.com/x')).toBe('abort');
      expect(decideCheckoutRequest(p, 'GET', 'https://cdn.example.com/x.js')).toBe('allow');
    }
    expect(decideCheckoutRequest('paystack', 'POST', 'https://api.paystack.co/checkout/charge')).toBe('allow');
    expect(decideCheckoutRequest('stripe', 'POST', 'https://api.paystack.co/checkout/charge')).toBe('abort');
    expect(decideCheckoutRequest('stripe', 'POST', 'https://api.stripe.com/v1/payment_pages/x/confirm')).toBe('allow');
  });
});

describe('paystackEvidence', () => {
  it('is live when anything is live, test only with a pk_test_ key, unknown otherwise', () => {
    expect(paystackEvidence(['{"key":"pk_test_ab12"}', '{"domain":"live"}'])).toEqual({ mode: 'live' });
    // Built from parts so the repository's secret scan does not read it as a key.
    expect(paystackEvidence([`?key=${['pk', 'live', 'x'].join('_')}`])).toEqual({ mode: 'live' });
    expect(paystackEvidence(['{"domain":"test","key":"pk_test_ab12"}'])).toEqual({ mode: 'test', publishableKey: 'pk_test_ab12' });
    expect(paystackEvidence(['{"domain":"test"}'])).toEqual({ mode: 'unknown' });
  });
});

describe('createCheckoutPayer (S7: nothing is typed into a live or unproven checkout)', () => {
  it('refuses a live Stripe session, a missing link and an expiry before any browser opens', async () => {
    const b = fakeBrowser();
    const payer = createCheckoutPayer({ launch: b.launch, timeoutMs: 1_000 });
    await expect(payer.pay('+12025550112', 'success', [reply('https://checkout.stripe.com/c/pay/cs_live_a1B2')])).rejects.toThrow('live mode');
    await expect(payer.pay('+12025550112', 'success', [reply('nothing to pay')])).rejects.toThrow('no checkout link');
    await expect(payer.pay('+12025550112', 'expire', [reply(STRIPE)])).rejects.toThrow('cannot expire');
    expect(b.launch).not.toHaveBeenCalled();
  });

  it('Paystack: live or unproven traffic is refused with no field filled', async () => {
    for (const traffic of [['{"domain":"live","key":"pk_test_x1"}'], []]) {
      const b = fakeBrowser(traffic);
      const payer = createCheckoutPayer({ launch: b.launch, timeoutMs: 1_000, proofTimeoutMs: 50 });
      await expect(payer.pay('+12025550102', 'success', [reply(PAYSTACK)])).rejects.toThrow(/live mode|not proven/);
      expect(b.typed).toEqual([]);
      expect(b.ctx.close).toHaveBeenCalled();
    }
  });

  it('Stripe success: the published 4242 card, then the page leaves the checkout', async () => {
    const b = fakeBrowser();
    const payer = createCheckoutPayer({ launch: b.launch, timeoutMs: 1_000 });
    await payer.pay('+12025550101', 'success', [reply(STRIPE)]);
    expect(b.typed).toContainEqual(['#cardNumber', '4242424242424242']);
    expect(b.waited.at(-1)).toBe('left the checkout');
    await payer.close();
    expect(b.browser.close).toHaveBeenCalledTimes(1);
  });

  it('Stripe decline: the published decline card, then Stripe\'s decline message must show on its page', async () => {
    const b = fakeBrowser();
    await createCheckoutPayer({ launch: b.launch, timeoutMs: 1_000 }).pay('+12025550112', 'decline', [reply(STRIPE)]);
    expect(b.typed).toContainEqual(['#cardNumber', '4000000000000002']);
    expect(b.waited.at(-1)).toMatch(/^text:card .*declined/);
  });

  it('Paystack success: only after its traffic proves test mode, the published card', async () => {
    const b = fakeBrowser(['{"data":{"domain":"test","key":"pk_test_ab12"}}']);
    await createCheckoutPayer({ launch: b.launch, timeoutMs: 1_000 }).pay('+12025550102', 'success', [reply(PAYSTACK)]);
    expect(b.typed[0]).toEqual(['label:card number', '4084084084084081']);
    expect(b.waited.at(-1)).toBe('left the checkout');
  });
});
