import { test, expect } from '@playwright/test';

test.describe('Marketing Pages', () => {
  test('homepage loads with key sections', async ({ page }) => {
    await page.goto('/');

    // Hero section
    await expect(page.locator('h1')).toContainText(/WhatsApp|Smarter/i);

    // Should have some CTA link to get-started
    await expect(page.locator('a[href*="get-started"]').first()).toBeAttached();

    // FAQ section
    await expect(page.getByRole('heading', { name: 'Before you start' })).toBeVisible();
  });

  test('homepage test chat can be used', async ({ page }) => {
    // With motion off the bot answers without its typing pause. The Delivery test below keeps the pause.
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.goto('/');
    // On a short screen the cookie banner covers the chat's list until it is answered.
    await page.getByRole('button', { name: 'Reject Non-Essential' }).click();
    await page.getByRole('link', { name: 'See it in action' }).click();
    await page.getByRole('group', { name: 'Pick an example' }).getByRole('button', { name: 'Buy a ticket' }).click();
    const chat = page.getByRole('log', { name: 'Practice chat' });
    await chat.getByRole('button', { name: 'View Events' }).click();
    // As in WhatsApp, a tap ticks the row and Send is what answers.
    const list = page.getByRole('dialog', { name: 'View Events' });
    const event = list.getByRole('radio', { name: 'Rooftop Highlife Night' });
    const send = list.getByRole('button', { name: 'Send' });
    await expect(event).not.toBeChecked();
    await expect(send).toBeDisabled();
    await event.click();
    await expect(event).toBeChecked();
    await expect(chat).not.toContainText('How many tickets?');
    await send.click();
    await expect(list).toHaveCount(0);
    await expect(chat).toContainText('How many tickets?');
    for (const answer of ['2 tickets', 'I Accept & Confirm', "I've Paid"]) {
      await expect(chat).not.toContainText('Ticket Confirmed!');
      await chat.getByRole('button', { name: answer, exact: true }).click();
    }
    await expect(chat).toContainText('Ticket Confirmed!');
    await chat.getByRole('button', { name: 'See your tickets full size' }).click();
    await expect(page.getByRole('dialog', { name: 'Your tickets' }).getByRole('img')).toHaveCount(2);
  });

  test('delivery page chat starts with a delivery', async ({ page }) => {
    await page.goto('/delivery');
    await expect(page.getByRole('button', { name: 'Get a delivery', pressed: true })).toBeVisible();
    const chat = page.getByRole('log', { name: 'Practice chat' });
    await chat.getByRole('button', { name: 'Choose Zone' }).click();
    const list = page.getByRole('dialog', { name: 'Choose Zone' });
    await list.getByRole('radio', { name: 'Yaba' }).click();
    await expect(list.getByRole('radio', { name: 'Yaba' })).toBeChecked();
    await expect(chat).not.toContainText('Please type your delivery address');
    await list.getByRole('button', { name: 'Send' }).click();
    await expect(chat).toContainText('Please type your delivery address');
  });

  test('FAQ page answers a search and opens from the header', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'FAQ' }).click();
    await page.getByRole('searchbox', { name: 'Search the questions' }).fill('Ghana');
    await expect(page.getByText('Ghana is coming soon.')).toBeVisible();
  });

  test('pricing page loads', async ({ page }) => {
    await page.goto('/pricing');
    // In CI (no Supabase), page shows "Pricing temporarily unavailable" fallback.
    // In production, it shows all three tier cards (Starter/Pro/Premium).
    // Wait for the page to settle into one of the two valid states.
    const fallback = page.getByRole('heading', { name: /Pricing temporarily unavailable/i });
    const starterHeading = page.getByRole('heading', { name: 'Starter' });

    // Wait for either state to render (client-side fetch + fallback takes a moment)
    await expect(fallback.or(starterHeading)).toBeVisible();

    const isFallback = await fallback.isVisible();
    if (!isFallback) {
      // Real pricing rendered — verify all three canonical tier headings
      await expect(starterHeading).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Pro' })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Premium' })).toBeVisible();
    }
  });

  test('login page loads', async ({ page }) => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { name: /sign in|log in|welcome/i })).toBeVisible();
  });

  test('signup page loads or redirects to launch when gate is closed', async ({ page }) => {
    await page.goto('/signup');
    // When signup gate is closed, redirects to /launch; when open, to /get-started or /login
    await expect(page).toHaveURL(/signup|login|get-started|launch/);
  });

  test('get-started page loads or redirects to launch when gate is closed', async ({ page }) => {
    await page.goto('/get-started');
    // When signup gate is closed, redirects to /launch; when open, shows wizard or /login
    await expect(page).toHaveURL(/get-started|login|launch/);
  });

  test('OG metadata is present', async ({ page }) => {
    await page.goto('/');

    const ogTitle = await page.locator('meta[property="og:title"]').getAttribute('content');
    expect(ogTitle).toBeTruthy();

    const ogDescription = await page.locator('meta[property="og:description"]').getAttribute('content');
    expect(ogDescription).toBeTruthy();

    const twitterCard = await page.locator('meta[name="twitter:card"]').getAttribute('content');
    expect(twitterCard).toBe('summary_large_image');
  });

  test('security headers are present', async ({ page }) => {
    const response = await page.goto('/');
    const headers = response!.headers();

    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['strict-transport-security']).toContain('max-age=');
    expect(headers['content-security-policy']).toBeTruthy();
  });
});

// ── Launch strip + modal integration (#446 → #460 compact redesign) ──

test.describe('Launch banner — mocked API integration', () => {
  const MOCK_ANNOUNCEMENT = {
    enabled: true,
    type: 'launch_countdown',
    headline: 'Waaiio launches October 11!',
    message: 'Be the first to know.',
    target_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    cta_text: null,
    cta_link: null,
    style: 'brand',
  };

  const MOCK_REGIONS = {
    regions: [
      { phone: '2348001234567', code: 'NG', name: 'Nigeria', flag: '\u{1F1F3}\u{1F1EC}' },
      { phone: '12025551234', code: 'US', name: 'United States', flag: '\u{1F1FA}\u{1F1F8}' },
    ],
  };

  async function setupMocks(page: import('@playwright/test').Page) {
    // Mock both APIs before navigating
    await page.route('**/api/site-announcement', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK_ANNOUNCEMENT) })
    );
    await page.route('**/api/launch/regions', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK_REGIONS) })
    );
  }

  test('live homepage keeps launch treatment hidden and offers signup', async ({ page }) => {
    await setupMocks(page);
    const announcement = page.waitForResponse('**/api/site-announcement');
    await page.goto('/');
    await announcement;
    await expect(page.getByRole('heading', { level: 1 })).toContainText('WhatsApp');
    await expect(page.locator('[data-testid="launch-strip"]')).toHaveCount(0);
    await expect(page.locator('[data-testid="launch-modal"]')).toHaveCount(0);
    await expect(page.getByRole('main').getByRole('link', { name: 'Start free', exact: true }).first()).toHaveAttribute('href', '/get-started');
    await expect(page.getByRole('link', { name: /Get (Launch )?Updates/i })).toHaveCount(0);
  });

  test('enabled launch_countdown renders compact strip and auto-opens modal', async ({ page }) => {
    await setupMocks(page);
    // Override timezone detection — use a timezone with no supported country match
    await page.addInitScript(() => {
      const original = Intl.DateTimeFormat.prototype.resolvedOptions;
      Intl.DateTimeFormat.prototype.resolvedOptions = function () {
        const opts = original.call(this);
        opts.timeZone = 'Asia/Tokyo';
        return opts;
      };
    });

    await page.goto('/features');
    // Compact launch strip should be visible
    const strip = page.locator('[data-testid="launch-strip"]');
    await expect(strip).toBeVisible({ timeout: 10000 });

    // Modal should auto-open on first visit
    const modal = page.locator('[data-testid="launch-modal"]');
    await expect(modal).toBeVisible({ timeout: 10000 });

    // Country selector should be inside modal (visible when >1 region)
    const selector = page.locator('[data-testid="country-selector"]');
    await expect(selector).toBeVisible();

    // #481: With no matching timezone, fallback to first available region
    // WhatsApp button should be visible (not a dead-end)
    const ctaButton = page.locator('[data-testid="whatsapp-button"]');
    await expect(ctaButton).toBeVisible();
  });

  test('selecting country A enables button targeting country A (no source suffix)', async ({ page }) => {
    await setupMocks(page);
    await page.addInitScript(() => {
      const original = Intl.DateTimeFormat.prototype.resolvedOptions;
      Intl.DateTimeFormat.prototype.resolvedOptions = function () {
        const opts = original.call(this);
        opts.timeZone = 'Asia/Tokyo';
        return opts;
      };
    });

    await page.goto('/features');
    // Wait for modal to auto-open
    const modal = page.locator('[data-testid="launch-modal"]');
    await expect(modal).toBeVisible({ timeout: 10000 });

    // Select Nigeria
    const selector = page.locator('[data-testid="country-selector"]');
    await selector.selectOption('NG');

    // Button should now be visible and target Nigeria — no (button) suffix
    const ctaButton = page.locator('[data-testid="whatsapp-button"]');
    await expect(ctaButton).toBeVisible();
    const href = await ctaButton.getAttribute('href');
    expect(href).toContain('wa.me/2348001234567');
    expect(href).not.toContain(encodeURIComponent('(button)'));
    expect(href).not.toContain(encodeURIComponent('(qr)'));
  });

  test('switching to country B changes button destination', async ({ page }) => {
    await setupMocks(page);
    await page.addInitScript(() => {
      const original = Intl.DateTimeFormat.prototype.resolvedOptions;
      Intl.DateTimeFormat.prototype.resolvedOptions = function () {
        const opts = original.call(this);
        opts.timeZone = 'Asia/Tokyo';
        return opts;
      };
    });

    await page.goto('/features');
    // Wait for modal to auto-open
    const modal = page.locator('[data-testid="launch-modal"]');
    await expect(modal).toBeVisible({ timeout: 10000 });

    const selector = page.locator('[data-testid="country-selector"]');
    const ctaButton = page.locator('[data-testid="whatsapp-button"]');

    // Select Nigeria first
    await selector.selectOption('NG');
    await expect(ctaButton).toBeVisible();
    const hrefNG = await ctaButton.getAttribute('href');
    expect(hrefNG).toContain('wa.me/2348001234567');

    // Switch to US
    await selector.selectOption('US');
    await expect(ctaButton).toBeVisible();
    const hrefUS = await ctaButton.getAttribute('href');
    expect(hrefUS).toContain('wa.me/12025551234');
    expect(hrefUS).not.toContain('2348001234567');
  });

  test('mobile viewport has no horizontal overflow', async ({ page }) => {
    await setupMocks(page);
    // Use a narrow mobile viewport
    await page.setViewportSize({ width: 375, height: 812 });

    await page.goto('/features');
    // Compact strip should be visible
    const strip = page.locator('[data-testid="launch-strip"]');
    await expect(strip).toBeVisible({ timeout: 10000 });

    // Open modal and select a country to render full content
    await page.locator('[data-testid="launch-modal"]').waitFor({ state: 'visible', timeout: 10000 });
    const selector = page.locator('[data-testid="country-selector"]');
    await selector.selectOption('NG');
    await expect(page.locator('[data-testid="whatsapp-button"]')).toBeVisible();

    // Close modal to check strip overflow
    await page.locator('[aria-label="Close modal"]').click();
    await expect(page.locator('[data-testid="launch-modal"]')).not.toBeVisible();

    // Check no horizontal overflow with strip visible
    const bodyWidth = await page.evaluate(() => document.body.scrollWidth);
    const viewportWidth = await page.evaluate(() => window.innerWidth);
    expect(bodyWidth).toBeLessThanOrEqual(viewportWidth);
  });
});
