/**
 * Live app robot J2 (#1666 r5 F3, F10, F12, S10): a customer books QA Salon's deposit service on
 * staging, proves their email with the code Waaiio sends, pays the deposit with Stripe's published
 * test card, and the merchant sees the booking with its deposit paid.
 *
 * Before the first write it checks: the target is exactly https://staging.waaiio.com; the deployed
 * build is the staging project on the staging database (release identity, exact SHA); and the shop
 * the page books for is QA Salon by id and name (TestBiz and every other shop are refused).
 * Requests to production Waaiio are aborted and fail the run; other hosts but staging, its database
 * and Stripe can be read, never written to. The consent banner is never accepted. The customer email
 * is this run's own +run<id> address on the Owner's inbox (Q6 = A). No phone is entered (optional).
 * Nothing the inbox, the page or a login holds is printed.
 */
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { verifyStagingIdentity } from '../fixtures/staging-guard';
import { assertQaShop, assertRobotStagingTarget, ROBOT_STAGING_ORIGIN } from '../../scripts/robot/target-guard';
import { decideStagingRequest, isProductionHost } from '../../scripts/robot/staging-journey-guard';
import { inboxConfigFromEnv, runAddress, waitForCode } from '../../scripts/robot/inbox';
import { testCard } from '../../scripts/robot/test-cards';
import { safeRequestLabel } from '../../scripts/robot/production-guard';
import { QA_SHOPS } from '../../scripts/qa-shops/shops';

const SALON = QA_SHOPS.salon;
const SERVICE = 'QA Deposit Cut';

test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
let productionHits: string[] = [];
let referenceCode = '';
let otpRequestedAt = new Date(0);

function requireEnv(name: string): string {
  const v = (process.env[name] ?? '').trim();
  if (!v) throw new Error(`BLOCKED: ${name} is not set`);
  return v;
}

async function guardedContext(browser: Browser): Promise<BrowserContext> {
  const ctx = await browser.newContext();
  await ctx.route('**/*', async route => {
    const req = route.request();
    const decision = decideStagingRequest(req.method(), req.url());
    if (decision === 'allow') return route.continue();
    if (decision === 'abort-production') productionHits.push(safeRequestLabel(req.method(), req.url()));
    return route.abort('blockedbyclient');
  });
  return ctx;
}

test.beforeAll(async ({ browser }) => {
  productionHits = [];
  referenceCode = '';
  const origin = assertRobotStagingTarget(ROBOT_STAGING_ORIGIN);
  // The deployed build: read its SHA, then require that exact SHA on the staging project and database.
  const res = await fetch(`${origin}/api/release-identity`, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  const sha = String(((await res.json()) as { sha?: unknown }).sha ?? '');
  await verifyStagingIdentity(`${origin}/`, sha);
  const buildFile = process.env.ROBOT_BUILD_FILE;
  if (buildFile) writeFileSync(buildFile, sha);
  context = await guardedContext(browser);
  page = await context.newPage();
});

test.afterAll(async () => { await context?.close(); });

test.afterEach(async () => {
  expect(productionHits, 'request to production Waaiio from a staging journey').toEqual([]);
});

test('customer picks the deposit service, a date and a time at QA Salon [j2:booking]', async () => {
  await page.goto(`${ROBOT_STAGING_ORIGIN}/b/${SALON.slug}`, { waitUntil: 'domcontentloaded' });
  expect(new URL(page.url()).origin).toBe(ROBOT_STAGING_ORIGIN);
  const name = (await page.getByRole('heading', { level: 1 }).first().innerText()).trim();

  await page.getByRole('button', { name: new RegExp(SERVICE) }).click();
  // The slot lookup names the business it books for: it must be QA Salon, before any write.
  await expect(page.getByRole('heading', { name: 'Pick a date' })).toBeVisible();
  const dates = page.locator('div.overflow-x-auto > button:not([disabled])');
  let picked = false;
  for (let i = 0; i < 14 && !picked; i++) {
    const slotsRes = page.waitForResponse(r => r.url().startsWith(`${ROBOT_STAGING_ORIGIN}/api/bookings/public/slots`), { timeout: 30_000 });
    await dates.nth(i).click();
    const res = await slotsRes;
    const businessId = new URL(res.url()).searchParams.get('businessId') ?? '';
    expect(assertQaShop({ id: businessId, name }).key, 'the page books for QA Salon').toBe('salon');
    // Read this date's result only after its lookup answered and the loading spinner is gone (no stale text).
    await expect(page.getByRole('heading', { name: 'Choose a time' })).toBeVisible();
    await expect(page.locator('.animate-spin')).toHaveCount(0, { timeout: 30_000 });
    const slot = page.getByRole('button', { name: /^\d{2}:\d{2}$/ }).first();
    const none = page.getByText('No available slots for this date.');
    await expect(slot.or(none)).toBeVisible({ timeout: 10_000 });
    if (await slot.isVisible()) {
      await slot.click();
      picked = true;
    } else {
      await page.getByRole('button', { name: 'Pick a different date' }).click();
    }
  }
  expect(picked, 'an open slot in the next 14 days').toBe(true);
  await expect(page.getByRole('heading', { name: 'Your details' })).toBeVisible();
});

test('customer proves their email with the code Waaiio sends [j2:email-code]', async () => {
  const inbox = inboxConfigFromEnv(process.env);
  const to = runAddress(inbox.user, requireEnv('ROBOT_RUN_ID'));
  await page.getByPlaceholder('John Doe').fill('QA Robot');
  await page.getByPlaceholder('john@example.com').fill(to);
  otpRequestedAt = new Date(Date.now() - 60_000);
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByPlaceholder('6-digit code')).toBeVisible({ timeout: 20_000 });
  const code = await waitForCode(inbox, { to, notBefore: otpRequestedAt, timeoutMs: 120_000 });
  await page.getByPlaceholder('6-digit code').fill(code);
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByRole('button', { name: 'Change' })).toBeVisible({ timeout: 20_000 });
});

test('customer pays the deposit with the Stripe test card [j2:payment]', async () => {
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('checkbox').check();
  const created = page.waitForResponse(r => r.url() === `${ROBOT_STAGING_ORIGIN}/api/bookings/public/create` && r.request().method() === 'POST');
  await page.getByRole('button', { name: /^Pay / }).click();
  const body = (await (await created).json()) as { referenceCode?: unknown; paymentUrl?: unknown };
  referenceCode = String(body.referenceCode ?? '');
  expect(referenceCode, 'booking reference').toMatch(/^[A-Z0-9-]{4,}$/);

  await page.waitForURL(u => u.hostname === 'checkout.stripe.com', { timeout: 60_000 });
  const card = testCard('stripe', 'success', { checkoutUrl: page.url() });
  const cardTab = page.getByTestId('card-accordion-item-button');
  if (await cardTab.waitFor({ state: 'visible', timeout: 5_000 }).then(() => true, () => false)) await cardTab.click();
  await page.locator('#cardNumber').fill(card.number);
  await page.locator('#cardExpiry').fill(card.expiry);
  await page.locator('#cardCvc').fill(card.cvc);
  await page.locator('#billingName').fill('QA Robot');
  const postal = page.locator('#billingPostalCode');
  if (await postal.isVisible().catch(() => false)) await postal.fill('20500');
  await page.getByTestId('hosted-payment-submit-button').click();

  await page.waitForURL(u => u.origin === ROBOT_STAGING_ORIGIN && u.pathname === '/payment-success', { timeout: 120_000 });
  expect(isProductionHost(new URL(page.url()).hostname)).toBe(false);
  await expect(page.getByRole('heading', { name: 'Payment Received!' })).toBeVisible({ timeout: 60_000 });
});

test('the merchant sees the booking with its deposit paid [j2:dashboard]', async ({ browser }) => {
  expect(referenceCode, 'booking reference from the payment step').not.toBe('');
  const merchant = await guardedContext(browser);
  try {
    const m = await merchant.newPage();
    await m.goto(`${ROBOT_STAGING_ORIGIN}/login`, { waitUntil: 'domcontentloaded' });
    expect(new URL(m.url()).origin, 'sign-in stayed on staging').toBe(ROBOT_STAGING_ORIGIN);
    await m.locator('input[type="email"]').fill(requireEnv('ROBOT_QA_SALON_EMAIL'));
    const password = m.locator('input[type="password"]');
    if (!(await password.isVisible())) await m.getByText(/email/i).first().click();
    expect(new URL(m.url()).origin, 'still on staging before the password').toBe(ROBOT_STAGING_ORIGIN);
    await password.fill(requireEnv('ROBOT_QA_SALON_PASSWORD'));
    await m.getByRole('button', { name: /sign in/i }).click();
    await m.waitForURL(u => u.origin === ROBOT_STAGING_ORIGIN && u.pathname.startsWith('/dashboard'), { timeout: 60_000 });

    // The deposit is marked paid by Stripe's webhook, which can land a little after the redirect.
    await expect(async () => {
      await m.goto(`${ROBOT_STAGING_ORIGIN}/dashboard/reservations`, { waitUntil: 'domcontentloaded' });
      await m.getByPlaceholder('Search name, phone, ref...').fill(referenceCode);
      await m.getByRole('row').filter({ hasText: referenceCode }).first().click();
      const drawer = m.locator('div.fixed.inset-0.z-50').filter({ has: m.getByRole('button', { name: 'Close' }) });
      await expect(drawer.getByText(referenceCode, { exact: true })).toBeVisible({ timeout: 10_000 });
      await expect(drawer.getByText('Deposit', { exact: true }).locator('..').getByText('paid', { exact: true })).toBeVisible({ timeout: 10_000 });
    }).toPass({ timeout: 180_000, intervals: [5_000, 15_000, 30_000] });
  } finally {
    await merchant.close();
  }
});
