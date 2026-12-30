/**
 * Live app robot J3 (#1666 r5 F4, F11, S10): production, Waaiio's own pages only.
 *
 * Opens home, pricing, sign-in and directory and checks each shows its main heading, then calls
 * the health endpoint and requires "status":"ok". It opens no merchant shop or booking page and
 * never clicks, types or submits anything (a unit test checks this file for it). The consent
 * banner is never accepted, so analytics stays opted out. A request guard aborts any non-GET
 * request to a Waaiio host that is not on the fixed allowlist, and the test fails if one happened.
 * Every non-GET request the pages sent (method, origin and path only) is written to ROBOT_WRITES_FILE;
 * the workflow prints the safe ones in the run summary for the Owner (F11 first-run evidence).
 */
import { test, expect, type Page } from '@playwright/test';
import { appendFileSync } from 'node:fs';
import { decideProductionRequest, safeRequestLabel } from '../../scripts/robot/production-guard';

const PRODUCTION = 'https://www.waaiio.com';

let blocked: string[] = [];
let observedWrites: string[] = [];

async function guard(page: Page) {
  blocked = [];
  observedWrites = [];
  await page.context().route('**/*', async route => {
    const req = route.request();
    const method = req.method();
    if (method !== 'GET' && method !== 'HEAD') observedWrites.push(safeRequestLabel(method, req.url()));
    if (decideProductionRequest(method, req.url()) === 'abort') {
      blocked.push(safeRequestLabel(method, req.url()));
      await route.abort('blockedbyclient');
      return;
    }
    await route.continue();
  });
}

test.afterEach(async () => {
  // First-run evidence (F11): every non-GET request the public pages made, method + origin + path only.
  const file = process.env.ROBOT_WRITES_FILE;
  if (file && observedWrites.length) appendFileSync(file, [...new Set(observedWrites)].map(l => l + '\n').join(''));
  expect(blocked, 'non-GET request to a Waaiio host (not on the allowlist)').toEqual([]);
});

const PAGES: Array<{ path: string; heading: RegExp }> = [
  { path: '/', heading: /./ },
  { path: '/pricing', heading: /Simple, transparent pricing/i },
  { path: '/login', heading: /^Sign in$/i },
  { path: '/directory', heading: /Business Directory/i },
];

test('home, pricing, sign-in and directory show their main heading [j3:pages]', async ({ page }) => {
  await guard(page);
  for (const { path, heading } of PAGES) {
    const res = await page.goto(PRODUCTION + path, { waitUntil: 'domcontentloaded' });
    expect(res?.status(), `${path} status`).toBeLessThan(400);
    expect(new URL(page.url()).origin, `${path} stayed on production`).toBe(PRODUCTION);
    const main = path === '/login' ? page.getByRole('heading', { name: heading }) : page.getByRole('heading', { level: 1, name: heading });
    await expect(main.first(), `${path} main heading`).toBeVisible({ timeout: 20_000 });
  }
});

test('health endpoint answers ok [j3:health]', async ({ request }) => {
  const res = await request.get(PRODUCTION + '/api/health', { maxRedirects: 0 });
  expect(res.status()).toBe(200);
  expect((await res.json()).status).toBe('ok');
});
