/**
 * Playwright config for the live app robot (#1666 r5). Used only by .github/workflows/live-robot.yml.
 *
 * - F5: exactly one retry; only a second failure counts.
 * - Each journey test has a hard 5-minute limit (edge case "timeout").
 * - Artifacts off (no trace, screenshot or video), as in the staging QA config, so nothing a page
 *   shows can leak into an uploaded file. Raw JSON results are read by the reporter and deleted.
 * - No baseURL: each spec names its own target and checks it.
 */
import { defineConfig, devices } from '@playwright/test';

export const ROBOT_RETRIES = 1;
export const ROBOT_TEST_TIMEOUT_MS = 5 * 60_000;

export default defineConfig({
  testDir: '.',
  testMatch: /.*\.spec\.ts$/,
  fullyParallel: false,
  forbidOnly: true,
  retries: ROBOT_RETRIES,
  workers: 1,
  reporter: 'list',
  timeout: ROBOT_TEST_TIMEOUT_MS,
  use: {
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
