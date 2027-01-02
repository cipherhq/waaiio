/**
 * Admin panel, staging only, read-only (#1699).
 *
 * Signs the staging QA admin in once (password, then the 2-step code computed from its secret),
 * then opens each page in the first slice and checks that its heading shows, the shell does not
 * show "Access Restricted", and the page throws no uncaught error. The only clicks are Sign In,
 * the 2-step submit, one sidebar link and Sign Out: nothing that changes data (#1699 A4).
 */
import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import {
  ADMIN_STAGING_ORIGIN,
  assertAdminStagingTarget,
  installAdminRequestGuard,
  readAdminStagingCredentials,
  totpNow,
  type AdminStagingCredentials,
} from '../fixtures/admin-staging-guard';

/** Route path → heading text it must show (a regex on the start), or null for a dynamic heading. */
export const ADMIN_PAGES: ReadonlyArray<readonly [string, RegExp | null]> = [
  // Shell
  ['dashboard', null],
  // Businesses
  ['businesses', /^Accounts/],
  ['verification', /^Verification/],
  ['category-templates', /^Category Templates/],
  ['impersonation-audit', /^Impersonation Audit/],
  // Money (view only)
  ['finance', /^Finance/],
  ['payouts', /^Payouts/],
  ['payments', /^Payments/],
  ['fee-invoices', null],
  ['pending-transfers', null],
  ['provider-refunds', null],
  // Operations
  ['orders', /^Orders/],
  ['bookings', /^Bookings/],
  ['subscriptions', /^Subscriptions/],
  ['recurring', /^Recurring Payments/],
  ['tickets', /^Tickets/],
  // Users
  ['users', /^Users/],
  ['customers', null],
  ['admin-team', /^Admin Team/],
  // Messaging
  ['bot-management', /^Bot Management/],
  ['bot-keywords', /^Bot Keywords/],
  ['whatsapp-channels', /^WhatsApp Channels/],
  ['broadcasts', /^Broadcasts/],
  ['notifications', /^Notifications/],
  ['support', /^Support Tickets/],
  // Content and system
  ['content', /^Content Management/],
  ['events', /^Events/],
  ['campaigns', /^Campaigns/],
  ['countries', /^Countries/],
  ['platform-settings', /^Platform Settings/],
  ['audit-log', /^Audit Log/],
  ['system-health', /^System Health/],
  // Vertical pages
  ['giving', /^Giving/],
  ['queue-management', /^Queue Management/],
  ['reports', /^Customer documents/],
];

const PRODUCTION_HINTS = ['admin.waaiio.com', '//waaiio.com', 'www.waaiio.com', 'cxcmiqotkowhxinjbytg'];

let context: BrowserContext;
let page: Page;
let blocked: string[] = [];
const pageErrors: string[] = [];

/** Waits out the last seconds of a 30-second window so the code cannot expire mid-submit. */
async function freshCode(secret: string): Promise<string> {
  const left = 30 - (Math.floor(Date.now() / 1000) % 30);
  if (left < 5) await new Promise(r => setTimeout(r, (left + 1) * 1000));
  return totpNow(secret);
}

async function signIn(p: Page, creds: AdminStagingCredentials): Promise<void> {
  await p.goto('/login');
  await p.locator('input[type="email"]').fill(creds.email);
  await p.locator('input[type="password"]').fill(creds.password);
  const signInButton = p.getByRole('button', { name: 'Sign In' });
  // A configured bot check keeps the button disabled. The tests never solve or bypass it (#1699).
  const enabled = await expect(signInButton).toBeEnabled({ timeout: 10_000 }).then(() => true, () => false);
  if (!enabled) {
    throw new Error('FAIL-CLOSED: the admin sign-in bot check is on for admin-staging; see #1699 (no site key, or the Turnstile test key, is required)');
  }
  await signInButton.click();

  const enrol = p.getByText('Set up two-factor authentication');
  const code = p.getByPlaceholder('000000');
  await expect(code.or(enrol)).toBeVisible({ timeout: 20_000 });
  if (await enrol.isVisible()) {
    throw new Error('FAIL-CLOSED: the QA admin has no verified 2-step factor; enrol it once by hand on admin-staging (#1699)');
  }
  await code.fill(await freshCode(creds.totpSecret));
  await code.press('Enter');
  await p.waitForURL(url => !url.pathname.startsWith('/login'), { timeout: 30_000 });
}

test.describe.serial('admin panel on staging (read-only)', () => {
  test.beforeAll(async ({ browser, baseURL }) => {
    assertAdminStagingTarget(baseURL);
    const creds = readAdminStagingCredentials();
    context = await browser.newContext({ baseURL: ADMIN_STAGING_ORIGIN });
    page = await context.newPage();
    blocked = await installAdminRequestGuard(page);
    page.on('pageerror', err => pageErrors.push(`${new URL(page.url()).pathname}: ${err.name}: ${err.message}`.slice(0, 300)));
    await signIn(page, creds);
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test('signs in with password and 2-step code and lands inside the console', async () => {
    expect(new URL(page.url()).origin).toBe(ADMIN_STAGING_ORIGIN);
    await expect(page.getByRole('navigation', { name: 'Admin menu' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Sign Out/ })).toBeVisible();
  });

  for (const [path, heading] of ADMIN_PAGES) {
    test(`/${path} loads with its heading and no error`, async () => {
      const errorsBefore = pageErrors.length;
      await page.goto(`/${path}`);
      expect(new URL(page.url()).pathname).toBe(`/${path}`);
      const h1 = page.getByRole('heading', { level: 1 }).first();
      await expect(h1).toBeVisible({ timeout: 20_000 });
      if (heading) await expect(h1).toHaveText(heading);
      await expect(page.getByText('Access Restricted')).toHaveCount(0);
      await expect(page.getByText('Checking admin access...')).toHaveCount(0);
      expect(pageErrors.slice(errorsBefore), `uncaught errors on /${path}`).toEqual([]);
    });
  }

  test('sidebar link routes inside the app without a full page load', async () => {
    await page.goto('/dashboard');
    await page.evaluate(() => { (window as unknown as { __spaMarker?: number }).__spaMarker = 1; });
    await page.getByRole('navigation', { name: 'Admin menu' }).getByRole('link', { name: 'Orders' }).click();
    await page.waitForURL('**/orders');
    await expect(page.getByRole('heading', { level: 1 }).first()).toHaveText(/^Orders/);
    expect(await page.evaluate(() => (window as unknown as { __spaMarker?: number }).__spaMarker)).toBe(1);
  });

  test('never sent a request towards production', async () => {
    const toProduction = blocked.filter(b => PRODUCTION_HINTS.some(h => b.includes(h)));
    expect(toProduction).toEqual([]);
  });

  test('signs out back to the sign-in page', async () => {
    await page.getByRole('button', { name: /Sign Out/ }).click();
    await page.waitForURL('**/login');
    await page.goto('/dashboard');
    await page.waitForURL('**/login', { timeout: 20_000 });
  });
});
