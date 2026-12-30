/** #1666 r5 F11, F12, S10, S7/S12 (test cards), F5 config: the live robot's guards. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { assertRobotPhone, isRobotPhone, robotPhone } from '../phone';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PRODUCTION_WRITE_ALLOWLIST, decideProductionRequest, isWaaiioHost, safeRequestLabel, safeWriteLabels, writeLabelsMarkdown } from '../production-guard';
import { assertTestMode, testCard } from '../test-cards';

describe('robot phones (F12): only +1 202 555 0190–0199', () => {
  it('accepts exactly the live robot\u2019s slice', () => {
    for (let n = 190; n <= 199; n++) expect(isRobotPhone(`+12025550${n}`)).toBe(true);
    for (const p of ['+12025550189', '+12025550200', '+12025550100', '12025550190', '+1 202 555 0190', '+120255501900', '+447700900190'])
      expect(isRobotPhone(p)).toBe(false);
    expect(() => assertRobotPhone('+12025550189')).toThrow(/reserved range/);
  });
  it('generates only numbers in the slice, at both ends', () => {
    expect(robotPhone(() => 190)).toBe('+12025550190');
    expect(robotPhone(() => 199)).toBe('+12025550199');
    expect(() => robotPhone(() => 200)).toThrow();
    for (let i = 0; i < 200; i++) expect(isRobotPhone(robotPhone())).toBe(true);
  });
});

describe('production request guard (F11)', () => {
  it('keeps the write allowlist exactly empty', () => {
    expect(PRODUCTION_WRITE_ALLOWLIST).toEqual([]);
    expect(Object.isFrozen(PRODUCTION_WRITE_ALLOWLIST)).toBe(true);
  });
  it('allows reads anywhere and writes to non-Waaiio hosts', () => {
    expect(decideProductionRequest('GET', 'https://www.waaiio.com/api/health')).toBe('allow');
    expect(decideProductionRequest('head', 'https://waaiio.com/')).toBe('allow');
    expect(decideProductionRequest('POST', 'https://o0.ingest.sentry.io/api/1/envelope/')).toBe('allow');
    expect(decideProductionRequest('POST', 'data:text/plain,x')).toBe('allow');
  });
  it('aborts every other method to a Waaiio host or the production database', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])
      for (const u of ['https://www.waaiio.com/api/x', 'https://waaiio.com/_vercel/insights/view', 'https://admin.waaiio.com/a',
        'https://cxcmiqotkowhxinjbytg.supabase.co/rest/v1/x', 'https://WWW.WAAIIO.COM/api/x'])
        expect(decideProductionRequest(m, u)).toBe('abort');
    expect(decideProductionRequest('POST', 'not a url')).toBe('abort');
  });
  it('does not mistake look-alike hosts for Waaiio', () => {
    expect(isWaaiioHost('waaiio.com.evil.example')).toBe(false);
    expect(isWaaiioHost('notwaaiio.com')).toBe(false);
  });
  it('labels requests without query or fragment', () => {
    expect(safeRequestLabel('post', 'https://www.waaiio.com/api/x?token=secret#f')).toBe('POST https://www.waaiio.com/api/x');
  });
});

describe('F11 first-run evidence reaches the run summary, safe labels only', () => {
  it('shows method + origin + path labels, once each', () => {
    const lines = [safeRequestLabel('post', 'https://www.waaiio.com/api/track?u=1#x'), 'POST https://www.waaiio.com/api/track', 'DELETE https://example.test:8443/a/b-c_d.e~f', ''];
    expect(safeWriteLabels(lines)).toEqual({ shown: ['POST https://www.waaiio.com/api/track', 'DELETE https://example.test:8443/a/b-c_d.e~f'], hidden: 0 });
  });
  it('never shows anything that could carry a personal or secret value; it only counts it', () => {
    const unsafe = [
      'POST https://www.waaiio.com/api/x?email=a@b.test', 'POST https://www.waaiio.com/u/someone@example.test',
      'POST https://www.waaiio.com/a%40b', 'POST http://www.waaiio.com/a', 'POST https://user:pw@www.waaiio.com/a',
      'GET https://www.waaiio.com/a', 'POST (unparseable URL)', 'POST https://www.waaiio.com/a#frag', 'POST https://www.waaiio.com/a b',
      `POST https://www.waaiio.com/${'a'.repeat(200)}`, 'POST https://www.waaiio.com/x\n- injected',
    ];
    const { shown, hidden } = safeWriteLabels(unsafe);
    expect(shown).toEqual([]);
    expect(hidden).toBe(unsafe.length);
    const md = writeLabelsMarkdown(unsafe);
    for (const u of ['@', '%40', 'pw', 'email', 'frag', 'injected']) expect(md).not.toContain(u);
    expect(md).toContain(`${unsafe.length} more not shown`);
  });
  it('lists at most 50 and says when there were none', () => {
    const many = Array.from({ length: 60 }, (_, i) => `POST https://example.test/p${i}`);
    expect(safeWriteLabels(many)).toMatchObject({ hidden: 10 });
    expect(safeWriteLabels(many).shown).toHaveLength(50);
    expect(writeLabelsMarkdown([])).toContain('None: the public pages sent no non-GET request.');
  });
  it('the CLI prints the summary from the spec\u2019s labels file, and treats a missing file as none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'robot-writes-'));
    const file = join(dir, 'writes.txt');
    writeFileSync(file, 'POST https://www.waaiio.com/api/track\nPOST https://www.waaiio.com/x?token=abc\n');
    const run = (f: string) => execFileSync('npx', ['tsx', 'scripts/robot/report-run.ts', 'writes', f], { encoding: 'utf8', timeout: 60_000 });
    const out = run(file);
    expect(out).toContain('- `POST https://www.waaiio.com/api/track`');
    expect(out).toContain('1 more not shown');
    expect(out).not.toContain('token');
    expect(run(join(dir, 'missing.txt'))).toContain('None:');
  }, 120_000);
  it('the J3 spec writes its labels to ROBOT_WRITES_FILE instead of an annotation nobody sees', () => {
    const spec = readFileSync('e2e/robot/production-pages.spec.ts', 'utf8');
    expect(spec).toContain('process.env.ROBOT_WRITES_FILE');
    expect(spec).toMatch(/appendFileSync\(file, \[\.\.\.new Set\(observedWrites\)\]/);
    expect(spec).not.toContain('annotations');
    expect(spec).toContain('safeRequestLabel(method, req.url())');
  });
});

describe('J3 production spec stays read-only (F4, F11, S10)', () => {
  const src = readFileSync('e2e/robot/production-pages.spec.ts', 'utf8').replace(/^\s*(\*|\/\/|\/\*).*$/gm, '');
  it('never clicks, types, presses, checks, selects, uploads or submits', () => {
    expect(src).not.toMatch(/\.(click|dblclick|fill|type|press|pressSequentially|check|uncheck|selectOption|setInputFiles|tap|dispatchEvent|submit)\s*\(/);
    expect(src).not.toMatch(/\.(post|put|patch|delete|fetch)\s*\(/);
  });
  it('opens only Waaiio\u2019s own pages, never a shop or booking page, and never accepts consent', () => {
    expect(src).toMatch(/const PRODUCTION = 'https:\/\/www\.waaiio\.com';/);
    expect(src).not.toMatch(/['"`]\/(s|b|m|pay|order|e|t)\//);
    expect(src).not.toMatch(/accept|consent|cookie/i);
    const paths = [...src.matchAll(/path: '([^']+)'/g)].map(m => m[1]);
    expect(paths).toEqual(['/', '/pricing', '/login', '/directory']);
  });
  it('installs the request guard and fails on a blocked request', () => {
    expect(src).toMatch(/decideProductionRequest\(/);
    expect(src).toMatch(/expect\(blocked,[^\n]*\)\.toEqual\(\[\]\);/);
  });
});

describe('robot Playwright config (F5, timeout)', () => {
  it('retries exactly once, 5 minutes per journey, artifacts off', () => {
    const cfg = readFileSync('e2e/robot/playwright.robot.config.ts', 'utf8');
    expect(cfg).toMatch(/export const ROBOT_RETRIES = 1;/);
    expect(cfg).toMatch(/retries: ROBOT_RETRIES,/);
    expect(cfg).toMatch(/export const ROBOT_TEST_TIMEOUT_MS = 5 \* 60_000;/);
    for (const k of ['trace', 'screenshot', 'video']) expect(cfg).toMatch(new RegExp(`${k}: 'off'`));
  });
});

describe('shared test-card helper (refuses live mode)', () => {
  // Built at runtime so the repository's secret scan never sees a live-key prefix in source.
  const LIVE_PK = ['pk', 'live', 'abc'].join('_');
  it('gives the published Stripe cards only with test-mode proof', () => {
    expect(testCard('stripe', 'success', { publishableKey: 'pk_test_abc' }).number).toBe('4242424242424242');
    expect(testCard('stripe', 'decline', { checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_a1B2#frag' }).number).toBe('4000000000000002');
  });
  it('gives the published Paystack card with its PIN and OTP', () => {
    expect(testCard('paystack', 'success', { publishableKey: 'pk_test_xyz' })).toMatchObject({ number: '4084084084084081', pin: '0000', otp: '123456' });
    expect(() => testCard('paystack', 'decline', { publishableKey: 'pk_test_xyz' })).toThrow(/No published/);
  });
  it('refuses live keys, live sessions and missing proof', () => {
    for (const ev of [
      { publishableKey: LIVE_PK }, { publishableKey: 'pk_test_abc', checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_live_x' },
      {}, { publishableKey: '' }, { publishableKey: 'test' }, { checkoutUrl: 'https://evil.example/cs_test_x' },
      { checkoutUrl: 'http://checkout.stripe.com/c/pay/cs_test_x' },
    ]) expect(() => assertTestMode('stripe', ev)).toThrow(/Refused/);
    expect(() => assertTestMode('paystack', { checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_test_x' })).toThrow(/Refused/);
  });
  it('returns a copy, so a caller cannot change the shared card', () => {
    const c = testCard('stripe', 'success', { publishableKey: 'pk_test_a' });
    c.number = '1';
    expect(testCard('stripe', 'success', { publishableKey: 'pk_test_a' }).number).toBe('4242424242424242');
  });
});
