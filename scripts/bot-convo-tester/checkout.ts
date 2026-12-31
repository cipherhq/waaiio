/**
 * Pays a chat's payment link on the provider's hosted test checkout, for the staging run (#1665 r7
 * F10, S7). It is the runner's `pay` dependency there; the in-process harness posts the provider's
 * signed webhook instead.
 *
 * Reused, not copied:
 * - `testCard` / `assertTestMode` (scripts/robot/test-cards.ts): only the providers' published
 *   test cards, and only once the checkout is proven to be in test mode;
 * - `decideStagingRequest` (scripts/robot/staging-journey-guard.ts): production Waaiio and the
 *   production database are aborted (and fail the payment); Stripe and staging are allowed; any
 *   other host may be read, never written to. Paystack's own hosts are allowed here as well,
 *   because its checkout posts to them;
 * - the Stripe card form steps of the live robot's J2 (e2e/robot/salon-booking.spec.ts).
 *
 * Order of checks, so nothing is ever typed into a live checkout (S7):
 * 1. the link is the newest checkout link in the chat, on checkout.stripe.com or
 *    checkout.paystack.com only;
 * 2. Stripe: the session id in the link is `cs_test_` (proven before the browser opens);
 *    Paystack: the checkout's own calls to api.paystack.co (request URLs and answers) carry a
 *    `pk_test_` public key and nothing live (a live public key or `"domain":"live"`), proven after the
 *    page loads and before any field is filled. That key is the evidence `testCard` checks;
 * 3. only then the published test card is entered.
 *
 * A declined card must show the decline on Stripe's page (the bot gets no event, F10). A success
 * must leave the checkout page. Each payment has its own browser context and an overall time limit.
 * Nothing here prints page content, card data or the link.
 */
import type { Browser, BrowserContext, Page } from '@playwright/test';
import { testCard, type TestCard } from '../robot/test-cards';
import { decideStagingRequest, type StagingDecision } from '../robot/staging-journey-guard';
import type { CapturedReply, PayInput } from './types';

export type CheckoutProvider = 'stripe' | 'paystack';
export interface CheckoutLink { provider: CheckoutProvider; url: string }

const LINK = /https:\/\/checkout\.(?:stripe|paystack)\.com\/\S+/g;

/** The newest checkout link in the replies, or null. Any other host is never returned (S7). */
export function newestCheckoutLink(replies: CapturedReply[]): CheckoutLink | null {
  const text = replies.map(r => r.text ?? '').join('\n');
  const raw = [...text.matchAll(LINK)].at(-1)?.[0].replace(/[*_).,]+$/, '');
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  if (u.hostname === 'checkout.stripe.com' && /^\/c\/pay\/cs_[A-Za-z0-9_]+$/.test(u.pathname)) return { provider: 'stripe', url: u.href };
  if (u.hostname === 'checkout.paystack.com' && /^\/[A-Za-z0-9]+$/.test(u.pathname)) return { provider: 'paystack', url: u.href };
  return null;
}

function isPaystackHost(h: string): boolean {
  return h === 'paystack.com' || h.endsWith('.paystack.com') || h === 'paystack.co' || h.endsWith('.paystack.co');
}

/** The browser's request rule for one payment: the robots' staging rule, plus Paystack's own hosts. */
export function decideCheckoutRequest(provider: CheckoutProvider, method: string, rawUrl: string): StagingDecision {
  const d = decideStagingRequest(method, rawUrl);
  if (d !== 'abort' || provider !== 'paystack') return d;
  try {
    const u = new URL(rawUrl);
    if (u.protocol === 'https:' && isPaystackHost(u.hostname.toLowerCase())) return 'allow';
  } catch { /* unparseable: stays aborted */ }
  return 'abort';
}

/**
 * What Paystack's checkout showed about its mode, from its own api.paystack.co traffic (request
 * URLs and answers, never page text): live if anything is live, test only with a `pk_test_` key.
 */
export type PaystackEvidence = { mode: 'live' } | { mode: 'test'; publishableKey: string } | { mode: 'unknown' };
export function paystackEvidence(texts: string[]): PaystackEvidence {
  const all = texts.join('\n');
  // Written as (pk)_live_ so the repository's secret scan does not read the pattern as a key.
  if (/"domain"\s*:\s*"live"|(pk)_live_/.test(all)) return { mode: 'live' };
  const key = /pk_test_[A-Za-z0-9]+/.exec(all)?.[0];
  return key ? { mode: 'test', publishableKey: key } : { mode: 'unknown' };
}

export interface CheckoutPayer {
  pay(phone: string, card: PayInput['card'], previous: CapturedReply[]): Promise<void>;
  close(): Promise<void>;
}

export interface CheckoutPayerOptions {
  /** Starts the browser once, on the first payment (Playwright's Chromium by default). */
  launch?: () => Promise<Browser>;
  /** Overall limit for one payment. */
  timeoutMs?: number;
  /** How long Paystack's own traffic has to prove test mode before the payment is refused. */
  proofTimeoutMs?: number;
}

const DECLINE_TEXT = /card (?:was|has been) declined/i;

async function launchChromium(): Promise<Browser> {
  const { chromium } = await import('@playwright/test');
  return chromium.launch();
}

async function fillStripe(page: Page, card: TestCard, timeoutMs: number) {
  const cardTab = page.getByTestId('card-accordion-item-button');
  if (await cardTab.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)) await cardTab.click();
  await page.locator('#cardNumber').fill(card.number);
  await page.locator('#cardExpiry').fill(card.expiry);
  await page.locator('#cardCvc').fill(card.cvc);
  await page.locator('#billingName').fill('QA Robot');
  const postal = page.locator('#billingPostalCode');
  if (await postal.isVisible().catch(() => false)) await postal.fill('20500');
  await page.getByTestId('hosted-payment-submit-button').click({ timeout: timeoutMs });
}

/** Paystack's card step, then its PIN and OTP steps when it asks for them. */
async function fillPaystack(page: Page, card: TestCard, timeoutMs: number) {
  await page.getByLabel(/card number/i).fill(card.number, { timeout: timeoutMs });
  await page.getByLabel(/expir|mm\s*\/\s*yy/i).fill(card.expiry);
  await page.getByLabel(/cvv|cvc/i).fill(card.cvc);
  await page.getByRole('button', { name: /^pay\b/i }).click();
  for (const [label, value] of [[/\bpin\b/i, card.pin], [/\botp\b|\bcode\b/i, card.otp]] as const) {
    if (!value) continue;
    const field = page.getByLabel(label).first();
    if (!(await field.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false))) continue;
    await field.fill(value);
    const go = page.getByRole('button', { name: /authori[sz]e|submit|continue|pay/i }).first();
    if (await go.isVisible().catch(() => false)) await go.click();
  }
}

export function createCheckoutPayer(o: CheckoutPayerOptions = {}): CheckoutPayer {
  const launch = o.launch ?? launchChromium;
  const timeoutMs = o.timeoutMs ?? 120_000;
  const proofTimeoutMs = o.proofTimeoutMs ?? 30_000;
  let browser: Promise<Browser> | null = null;

  async function payOnce(card: PayInput['card'], previous: CapturedReply[]) {
    if (card === 'expire') throw new Error('FAIL-CLOSED: a staging run cannot expire a payment link');
    const link = newestCheckoutLink(previous);
    if (!link) throw new Error('no checkout link in the chat');
    // Stripe: test mode is proven by the link itself, before any browser opens.
    const stripeCard = link.provider === 'stripe' ? testCard('stripe', card, { checkoutUrl: link.url }) : null;

    browser ??= launch();
    const ctx: BrowserContext = await (await browser).newContext();
    const productionHits: string[] = [];
    const paystackSeen: string[] = [];
    try {
      await ctx.route('**/*', async route => {
        const req = route.request();
        const decision = decideCheckoutRequest(link.provider, req.method(), req.url());
        if (decision === 'allow') return route.continue();
        if (decision === 'abort-production') productionHits.push(req.method());
        return route.abort('blockedbyclient');
      });
      const page = await ctx.newPage();
      if (link.provider === 'paystack') {
        const fromApi = (url: string) => { try { return new URL(url).hostname.toLowerCase() === 'api.paystack.co'; } catch { return false; } };
        page.on('request', req => { if (fromApi(req.url())) paystackSeen.push(req.url()); });
        page.on('response', res => { if (fromApi(res.url())) res.text().then(t => { paystackSeen.push(t); }, () => {}); });
      }
      await page.goto(link.url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });

      if (link.provider === 'stripe') {
        await fillStripe(page, stripeCard!, timeoutMs);
        if (card === 'decline') {
          // F10: Stripe shows the decline on its own page and sends the bot nothing.
          await page.getByText(DECLINE_TEXT).first().waitFor({ state: 'visible', timeout: timeoutMs });
        } else {
          await page.waitForURL(u => u.hostname !== 'checkout.stripe.com', { timeout: timeoutMs });
        }
      } else {
        // Paystack: wait for its own traffic to prove test mode; anything live or unproven is refused.
        const deadline = Date.now() + proofTimeoutMs;
        while (paystackEvidence(paystackSeen).mode === 'unknown' && Date.now() < deadline) await page.waitForTimeout(500);
        const ev = paystackEvidence(paystackSeen);
        if (ev.mode === 'live') throw new Error('Refused: the checkout is in live mode');
        if (ev.mode !== 'test') throw new Error('Refused: test mode not proven for this checkout');
        const pcard = testCard('paystack', card, { publishableKey: ev.publishableKey });
        await fillPaystack(page, pcard, timeoutMs);
        await page.waitForURL(u => u.hostname !== 'checkout.paystack.com', { timeout: timeoutMs });
      }
      if (productionHits.length) throw new Error('FAIL-CLOSED: the checkout tried to reach production Waaiio');
    } finally {
      await ctx.close().catch(() => {});
    }
  }

  return {
    async pay(_phone, card, previous) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('payment took too long')), timeoutMs + 30_000); });
      try {
        await Promise.race([payOnce(card, previous), limit]);
      } finally {
        clearTimeout(timer);
      }
    },
    async close() {
      if (browser) await (await browser).close().catch(() => {});
      browser = null;
    },
  };
}
