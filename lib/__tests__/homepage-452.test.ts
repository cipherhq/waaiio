/**
 * Homepage simplification (#452) — regression tests
 *
 * Proves removed claims, accurate provider wording, correct launch authority,
 * and structural integrity of the simplified homepage.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// The home page as agreed on 2026-12-25. What it shows is tested by rendering it, in home-page.test.tsx.
const homeSrc = ['app/(marketing)/page.tsx', 'app/(marketing)/HomeHero.tsx', 'app/(marketing)/SampleOrders.tsx', 'app/(marketing)/SampleStore.tsx', 'components/marketing/TryWaaiio.tsx', 'components/marketing/ChatSample.tsx']
  .map((file) => readFileSync(resolve(__dirname, '../..', file), 'utf-8')).join('\n');
const footerSrc = readFileSync(resolve(__dirname, '../../components/marketing/Footer.tsx'), 'utf-8');

const pageSrc = readFileSync(
  resolve(__dirname, '../../app/(marketing)/page.tsx'),
  'utf-8'
);

const navbarSrc = readFileSync(
  resolve(__dirname, '../../components/marketing/Navbar.tsx'),
  'utf-8'
);

const mobileMenuSrc = readFileSync(
  resolve(__dirname, '../../components/marketing/MobileMenu.tsx'),
  'utf-8'
);

describe('#452 homepage simplification — removed claims', () => {
  it('does not contain unsupported statistics', () => {
    // All unsourced problem-section stats must be removed
    expect(homeSrc).not.toContain('40%');
    expect(homeSrc).not.toContain('67%');
    expect(homeSrc).not.toContain('60%');
    expect(homeSrc).not.toContain("30%");
    // '3x' as a stat claim (not CSS like text-3xl)
    expect(homeSrc).not.toMatch(/['"]3x['"]/);
    expect(homeSrc).not.toContain('5hrs');
  });

  it('does not contain fabricated testimonials', () => {
    expect(homeSrc).not.toContain('TestimonialCard');
    expect(homeSrc).not.toContain('Pastor Grace');
    expect(homeSrc).not.toContain('Adebayo O.');
    expect(homeSrc).not.toContain('Chioma N.');
    expect(homeSrc).not.toContain("King's Cuts");
    expect(homeSrc).not.toContain('What our users say');
  });

  it('does not contain inflated quantity claims', () => {
    expect(homeSrc).not.toContain('89+');
    expect(homeSrc).not.toContain('30 Capabilities');
    expect(homeSrc).not.toContain('thousands');
    expect(homeSrc).not.toContain('Join thousands');
  });

  it('does not contain unsupported Meta partnership wording beyond official badge', () => {
    const combined = homeSrc;
    expect(combined).not.toContain('Official Technology Partner');
    expect(combined).not.toContain('Meta Verified Technology Provider');
  });

  it('JSON-LD does not claim unverified awards or memberships', () => {
    expect(pageSrc).not.toContain('"award"');
    expect(pageSrc).not.toContain('"memberOf"');
    expect(pageSrc).not.toContain('Meta Business Partners');
    expect(pageSrc).not.toContain('Meta Verified Tech Provider');
  });
});

describe('#452 homepage simplification — provider truth', () => {
  // "FAQ mentions all supported gateways" stood here and asked for five names. The Owner settled on two (2026-12-25).
  // home-page.test.tsx checks both pages as shown to visitors and to Google.
  it('homepage shows only Stripe and Paystack as payment providers', () => {
    expect(homeSrc).toContain('Stripe');
    expect(homeSrc).toContain('Paystack');
    expect(homeSrc).not.toMatch(/Flutterwave|\bSquare\b|PayPal/);
  });
});

describe('#452 homepage simplification — pricing and trial', () => {
  it('homepage directs visitors to authoritative pricing', () => {
    expect(homeSrc).not.toContain('getPricingTiers');
    expect(homeSrc).toContain('href="/pricing"');
    expect(homeSrc).not.toContain('formatCurrency');
  });

  it('does not introduce hardcoded specific trial duration claim', () => {
    expect(homeSrc).not.toMatch(/30.day.*trial/i);
    expect(homeSrc).not.toMatch(/14.day.*trial/i);
    expect(pageSrc).not.toMatch(/30.day.*trial/i);
    expect(pageSrc).not.toMatch(/14.day.*trial/i);
  });
});

describe('#452 homepage simplification — launch authority', () => {
  it('does not hardcode a launch date', () => {
    const combined = homeSrc;
    expect(combined).not.toContain('October 11');
    expect(combined).not.toContain('2026-10-11');
    expect(combined).not.toContain('Oct 11');
  });

  it('does not hardcode arbitrary WhatsApp numbers', () => {
    expect(homeSrc).not.toContain('12029226251');
    expect(homeSrc).not.toMatch(/wa\.me\/\d+/);
  });

  it('does not read raw platform_settings directly', () => {
    expect(pageSrc).not.toContain("from('platform_settings')");
    expect(homeSrc).not.toContain("from('platform_settings')");
  });

  it('preserves existing launch config authority (SiteAnnouncement in layout)', () => {
    const layoutSrc = readFileSync(
      resolve(__dirname, '../../app/(marketing)/layout.tsx'),
      'utf-8'
    );
    expect(layoutSrc).toContain('SiteAnnouncement');
  });
});

describe('#452 homepage simplification — navigation CTAs', () => {
  it('navbar CTA opens the existing gated signup flow', () => {
    expect(navbarSrc).toContain('href="/get-started"');
    expect(navbarSrc).toContain('Start free');
    expect(navbarSrc).not.toContain('href="/launch"');
  });

  it('mobile menu leaves signup to the header, which stays visible on phones', () => {
    // Rendered proof: lib/__tests__/marketing-shell.test.tsx
    expect(mobileMenuSrc).not.toContain('href="/launch"');
  });

  it('homepage CTAs link to signup without launch updates', () => {
    // Owner opened signup; server-side signup authority remains intact.
    expect(homeSrc).toContain('href="/get-started"');
    expect(homeSrc).not.toContain('href="/launch"');
    expect(homeSrc).not.toMatch(/Get (Launch )?Updates|when Waaiio launches/);
  });
});

describe('#452 homepage simplification — removed sections', () => {
  it('does not contain the comparison table', () => {
    expect(homeSrc).not.toContain('WhatsApp Business vs');
    expect(homeSrc).not.toContain('Comparison');
  });

  it('does not contain the industry showcase', () => {
    expect(homeSrc).not.toContain('IndustryShowcase');
    expect(homeSrc).not.toContain('Business Types');
  });

  it('does not contain the problem/fear section', () => {
    expect(homeSrc).not.toContain('losing time and money');
    expect(homeSrc).not.toContain('The problem');
  });

  it('does not contain the 10-card capability wall', () => {
    expect(homeSrc).not.toContain('Cuts No-Shows');
    expect(homeSrc).not.toContain('Loyalty Without an App');
    expect(homeSrc).not.toContain('Scan to Pay');
  });

  it('does not contain "Why Waaiio" cards', () => {
    expect(homeSrc).not.toContain('WhyCard');
    expect(homeSrc).not.toContain("What WhatsApp Business can't do");
  });

  it('does not contain repeated NL examples section', () => {
    expect(homeSrc).not.toContain('No menus. No buttons. Just talk');
    expect(homeSrc).not.toContain('People already know how to use it');
  });
});

describe('#452 homepage simplification — WhatsApp platform wording', () => {
  it('uses factual "Built on WhatsApp Business Platform" wording', () => {
    expect(footerSrc).toContain('Built on WhatsApp Business Platform');
  });
});

describe('#452 homepage simplification — unsupported language claims', () => {
  it('does not claim a specific unsupported language count', () => {
    const combined = homeSrc;
    expect(combined).not.toContain('7 languages');
    expect(combined).not.toMatch(/in \d+ languages/);
  });

  it('structured metadata does not advertise uncertified Pidgin', () => {
    expect(pageSrc).not.toMatch(/availableLanguage.*Pidgin/);
  });

  it('structured metadata availableLanguage contains only production-certified languages', () => {
    const match = pageSrc.match(/availableLanguage:\s*\[([^\]]+)\]/);
    expect(match).not.toBeNull();
    const languages = match![1].replace(/'/g, '').split(',').map(s => s.trim());
    // Must not contain uncertified languages
    expect(languages).not.toContain('Pidgin');
    expect(languages).not.toContain('Yoruba');
    expect(languages).not.toContain('Igbo');
    expect(languages).not.toContain('Hausa');
    expect(languages).not.toContain('Twi');
  });
});

describe('#452 homepage simplification — setup wording truth', () => {
  it('does not claim bot goes live instantly', () => {
    expect(homeSrc).not.toContain('goes live instantly');
  });
});

describe('live homepage navigation retains account access', () => {
  it('navbar retains sign-in and dashboard links', () => {
    expect(navbarSrc).toContain('href="/login"');
    expect(navbarSrc).toContain('href="/dashboard"');
  });
  it('mobile menu retains the sign-in link', () => {
    expect(mobileMenuSrc).toContain('href="/login"');
  });
});
