/**
 * Playwright config for the admin-panel staging tests (#1699).
 *
 * Runs only against https://admin-staging.waaiio.com (the spec re-checks this with
 * assertAdminStagingTarget before any browser opens). Artifacts stay off so no screenshot,
 * trace or video can capture the QA admin's session. One worker: the specs share one signed-in
 * page so the QA admin signs in once per run.
 *
 * Used via: npx playwright test --config=e2e/admin-staging/playwright.admin-staging.config.ts
 */
import { defineConfig, devices } from '@playwright/test';
import { ADMIN_STAGING_ORIGIN } from '../fixtures/admin-staging-guard';

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: 1,
  reporter: 'list',
  timeout: 45_000,
  use: {
    baseURL: ADMIN_STAGING_ORIGIN,
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
