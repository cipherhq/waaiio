/**
 * Staging QA: refund fix PR 6b merchant screens at phone width (AT-23c).
 *
 * Real-browser check at 375 px, run against STAGING before release (not in PR
 * CI: the PR's playwright job has no Supabase, so the dashboard cannot open
 * there; PR CI has the rendered checks instead).
 *
 * Read only: opens screens and the refund window and checks the approved words
 * and that nothing is wider than the screen. It never confirms a refund.
 *
 * PRE-RUN (QA data on staging, set up through the approved QA workflow, not here):
 * 1. Two QA merchants with payouts held by Waaiio: one in the UK (GBP, Stripe)
 *    and one in Canada (CAD, Stripe). Run this spec once per merchant, with
 *    E2E_STAGING_EMAIL / E2E_STAGING_PASSWORD set to that merchant.
 * 2. For each: one order paid by card, held by Waaiio, not yet refunded, with a
 *    provider fee recorded; its reference code (as shown on Dashboard, Orders)
 *    in E2E_REFUND_ORDER_REF. The spec opens that order and its "Refund" button.
 * 3. For each: at least one payout in history (any status), and, for the W6
 *    line, a refund that left the shop owing (optional: W6 is checked only when
 *    E2E_EXPECT_OWES=1).
 * 4. E2E_STAGING_URL and E2E_DEPLOYMENT_SHA for the deployed staging build.
 */
import { test, expect } from '../fixtures/auth';
import type { Page } from '@playwright/test';

test.use({ viewport: { width: 375, height: 812 } });

const plain = (t: string | null) => (t ?? '').replace(/[  ]/g, ' ');

/** Nothing on the page is wider than the 375 px screen (no sideways scrolling). */
async function fitsTheScreen(page: Page) {
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(376);
}

test.describe('Refund fix PR 6b at 375 px (staging)', () => {
  test('Payouts: "Waiting to be paid" (N3); no "Pending Payouts"; W6 when the shop owes', async ({ merchantPage }) => {
    await merchantPage.goto('/dashboard/payouts');
    await merchantPage.waitForLoadState('networkidle');
    await expect(merchantPage).not.toHaveURL(/\/login/);
    const text = plain(await merchantPage.locator('body').textContent());
    expect(text).toContain('Waiting to be paid');
    expect(text).not.toContain('Pending Payouts');
    if (process.env.E2E_EXPECT_OWES === '1') {
      expect(text).toMatch(/You owe .+ from refunds\. It comes out of your next sales\. You do not need to do anything\./);
    }
    await fitsTheScreen(merchantPage);
  });

  test('History: payout rows never say "No further reason recorded."', async ({ merchantPage }) => {
    await merchantPage.goto('/dashboard/payouts');
    await merchantPage.waitForLoadState('networkidle');
    const text = plain(await merchantPage.locator('body').textContent());
    expect(text).not.toContain('No further reason recorded.');
    await fitsTheScreen(merchantPage);
  });

  test('Financials: the "Provider fees" card', async ({ merchantPage }) => {
    await merchantPage.goto('/dashboard/financials');
    await merchantPage.waitForLoadState('networkidle');
    await expect(merchantPage.getByText('Provider fees', { exact: true })).toBeVisible();
    await fitsTheScreen(merchantPage);
  });

  test('Refund window: the fee sentence for a full refund (W1 or W3) before Confirm; never confirmed here', async ({ merchantPage }) => {
    const ref = process.env.E2E_REFUND_ORDER_REF;
    if (!ref) throw new Error('BLOCKED: E2E_REFUND_ORDER_REF (the QA order\'s reference code) is required (see PRE-RUN)');
    await merchantPage.goto('/dashboard/orders');
    await merchantPage.waitForLoadState('networkidle');
    await merchantPage.getByText(ref, { exact: false }).first().click();
    await merchantPage.getByRole('button', { name: 'Refund', exact: true }).click();
    const preview = merchantPage.getByTestId('refund-preview');
    await expect(preview).toBeVisible();
    expect(plain(await preview.textContent())).toMatch(/Your payment provider (does not return its fee\.|may not return its fee\.)/);
    await expect(merchantPage.getByText('Waiting for approval')).toHaveCount(0); // never before Confirm
    await fitsTheScreen(merchantPage);
    await merchantPage.getByRole('button', { name: 'Cancel' }).click();
  });
});
