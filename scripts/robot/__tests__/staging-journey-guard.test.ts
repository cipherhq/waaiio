/** #1666 r5 F10, B4: the request guard J2 runs under on staging. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { decideStagingRequest, isProductionHost } from '../staging-journey-guard';

describe('decideStagingRequest', () => {
  it('aborts every request to production Waaiio or the production database, reads included', () => {
    for (const u of ['https://www.waaiio.com/api/health', 'https://waaiio.com/', 'https://admin.waaiio.com/x', 'https://cxcmiqotkowhxinjbytg.supabase.co/rest/v1/x']) {
      for (const m of ['GET', 'POST']) expect(decideStagingRequest(m, u), `${m} ${u}`).toBe('abort-production');
    }
  });
  it('allows the staging site, the staging database and Stripe test checkout', () => {
    for (const u of ['https://staging.waaiio.com/api/bookings/public/create', 'https://tqjvrzopvtczxfxiwmnz.supabase.co/auth/v1/token',
      'https://checkout.stripe.com/c/pay/cs_test_abc', 'https://api.stripe.com/v1/payment_pages', 'https://m.stripe.network/inner.html']) {
      expect(decideStagingRequest('POST', u), u).toBe('allow');
    }
  });
  it('lets other hosts be read but never written to', () => {
    expect(decideStagingRequest('GET', 'https://fonts.example.test/a.woff2')).toBe('allow');
    expect(decideStagingRequest('POST', 'https://analytics.example.test/collect')).toBe('abort');
    expect(decideStagingRequest('POST', 'https://evilstripe.com/x')).toBe('abort');
    expect(decideStagingRequest('POST', 'http://checkout.stripe.com/x')).toBe('abort');
    expect(decideStagingRequest('POST', 'not a url')).toBe('abort');
  });
  it('treats only the exact staging host as staging', () => {
    expect(isProductionHost('staging.waaiio.com')).toBe(false);
    expect(isProductionHost('staging.waaiio.com.example.test')).toBe(false);
    expect(isProductionHost('xstaging.waaiio.com')).toBe(true);
  });
});

describe('J2 spec safety (source)', () => {
  const src = readFileSync('e2e/robot/salon-booking.spec.ts', 'utf8');
  it('checks the target, the deployed build and the QA shop before its first write, and uses only test cards', () => {
    const firstWrite = src.indexOf("getByRole('button', { name: 'Verify' })");
    for (const guard of ['assertRobotStagingTarget(', 'verifyStagingIdentity(', 'assertQaShop(']) {
      expect(src.indexOf(guard), guard).toBeGreaterThan(-1);
      expect(src.indexOf(guard), `${guard} before the first write`).toBeLessThan(firstWrite);
    }
    expect(src).toContain("testCard('stripe', 'success'");
    expect(src).not.toMatch(/\b4[0-9]{15}\b/);
  });
  it('never accepts the consent banner and never prints the inbox code or a login', () => {
    expect(src).not.toMatch(/Accept all|Accept cookies|getByRole\('button', \{ name: \/?accept/i);
    expect(src).not.toMatch(/console\.(log|info|warn|error)/);
  });
});
