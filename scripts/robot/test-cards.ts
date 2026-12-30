/**
 * Shared test-card helper for the robots (#1666 r5 S7/S12, #1665 r7 S7). It hands out only the
 * payment providers' own published test card numbers, and only once the caller has shown that
 * the checkout is in test mode. It refuses anything that looks live, so a robot can never pay
 * with real money even if a shop were misconfigured.
 *
 * Published test values: Stripe https://docs.stripe.com/testing, Paystack
 * https://paystack.com/docs/payments/test-payments. These numbers never charge anyone.
 */
export type Provider = 'stripe' | 'paystack';
export type CardOutcome = 'success' | 'decline';

export interface TestCard {
  number: string;
  /** MM/YY, any future date the providers accept. */
  expiry: string;
  cvc: string;
  /** Paystack's test card asks for these after the card step. */
  pin?: string;
  otp?: string;
}

const CARDS: Record<Provider, Partial<Record<CardOutcome, TestCard>>> = {
  stripe: {
    success: { number: '4242424242424242', expiry: '12/34', cvc: '123' },
    decline: { number: '4000000000000002', expiry: '12/34', cvc: '123' },
  },
  paystack: {
    success: { number: '4084084084084081', expiry: '12/34', cvc: '408', pin: '0000', otp: '123456' },
  },
};

/** Proof of test mode the caller read from the checkout itself. */
export interface TestModeEvidence {
  /** The publishable key the checkout page uses: a Stripe test or live publishable key. */
  publishableKey?: string | null;
  /** The hosted checkout URL (Stripe: a cs_test_ session id). */
  checkoutUrl?: string | null;
}

/** Throws unless the evidence shows a test-mode checkout of this provider and nothing live. */
export function assertTestMode(provider: Provider, evidence: TestModeEvidence): void {
  const key = evidence.publishableKey?.trim() ?? '';
  const url = evidence.checkoutUrl?.trim() ?? '';
  if (/(^|[^a-z])(pk|sk|rk)_live_/i.test(key) || /(pk|sk|rk|cs)_live_/i.test(url)) {
    throw new Error('Refused: the checkout is in live mode');
  }
  let proven = key.startsWith('pk_test_');
  if (!proven && provider === 'stripe' && url) {
    try {
      const u = new URL(url);
      proven = u.protocol === 'https:' && u.hostname === 'checkout.stripe.com' && /\/cs_test_[A-Za-z0-9]+/.test(u.pathname);
    } catch { proven = false; }
  }
  if (!proven) throw new Error('Refused: test mode not proven for this checkout');
}

/** The published test card for this provider and outcome, after proving test mode. */
export function testCard(provider: Provider, outcome: CardOutcome, evidence: TestModeEvidence): TestCard {
  assertTestMode(provider, evidence);
  const card = CARDS[provider][outcome];
  if (!card) throw new Error(`No published ${provider} test card for ${outcome}`);
  return { ...card };
}
