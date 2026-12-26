/**
 * #481 — Hero trust marks + footer @waaiiobot social links
 *
 * QR fallback tests are already on main via PR #484.
 * This file covers only the incremental #487 scope.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const FOOTER = readFileSync(join(process.cwd(), 'components/marketing/Footer.tsx'), 'utf-8');

// The home page agreed on 2026-12-25 leaves these to the footer, which every public page shows.
describe('Trust marks (#481)', () => {
  it('footer says "Built on WhatsApp Business Platform" and "Meta Business Partner"', () => {
    expect(FOOTER).toContain('Built on WhatsApp Business Platform');
    expect(FOOTER).toContain('Meta Business Partner');
  });
});

describe('Footer social links — @waaiiobot (#481)', () => {
  it('has Instagram link for @waaiiobot', () => {
    expect(FOOTER).toContain('https://instagram.com/waaiiobot');
    expect(FOOTER).toContain('aria-label="Instagram @waaiiobot"');
  });

  it('has TikTok link for @waaiiobot', () => {
    expect(FOOTER).toContain('https://tiktok.com/@waaiiobot');
    expect(FOOTER).toContain('aria-label="TikTok @waaiiobot"');
  });

  it('has X link for @waaiiobot (not @waaiio)', () => {
    expect(FOOTER).toContain('https://x.com/waaiiobot');
    expect(FOOTER).toContain('aria-label="X @waaiiobot"');
    expect(FOOTER).not.toContain('https://x.com/waaiio"');
  });

  it('social links use safe external-link behavior', () => {
    const socialLinks = FOOTER.match(/href="https:\/\/(instagram|tiktok|x)\.com[^"]*"[^>]*/g) || [];
    expect(socialLinks.length).toBeGreaterThanOrEqual(3);
    for (const link of socialLinks) {
      expect(link).toContain('target="_blank"');
      expect(link).toContain('rel="noopener noreferrer"');
    }
  });

  it('retains existing WhatsApp and LinkedIn links', () => {
    expect(FOOTER).toContain('wa.me/12029226251');
    expect(FOOTER).toContain('linkedin.com/company/waaiio');
  });
});

describe('#484 QR fallback behavior preserved on current main', () => {
  const SITE_ANNOUNCEMENT = readFileSync(join(process.cwd(), 'components/marketing/SiteAnnouncement.tsx'), 'utf-8');

  it('SiteAnnouncement uses fallback pattern (merged via #484)', () => {
    expect(SITE_ANNOUNCEMENT).toMatch(/setSelectedCode\(match\?\.code\s*\|\|\s*list\[0\]\?\.code/);
    expect(SITE_ANNOUNCEMENT).not.toMatch(/setSelectedCode\(match\s*\?\s*match\.code\s*:\s*null\)/);
  });
});
