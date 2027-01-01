/**
 * White-label shops never show "Powered by" (Owner rule 2026-11-05), on every
 * surface: web pages, emails, receipts, PDFs and WhatsApp.
 *
 * Before this change the web pages, emails, receipts and PDFs decided from the
 * plan alone (`isWhiteLabel(tier)` or `PRICING_TIERS[tier].whitelabel`). No plan
 * is white-label, so a shop with its own `businesses.is_whitelabel` switch on
 * still showed "Powered by Waaiio" there, while its WhatsApp menus hid it.
 * A shop that is not white-label must look exactly as before.
 */
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PRICING_TIERS, type SubscriptionTier } from '@/lib/constants';
import {
  getPoweredByFooter, getPoweredByHtml, getPoweredByInteractiveFooter, isBusinessWhiteLabel, isWhiteLabel,
} from '@/lib/whitelabel';
import { ReceiptClient } from '@/app/receipts/[code]/ReceiptClient';

const ROOT = join(__dirname, '..', '..');
const TIERS = Object.keys(PRICING_TIERS) as SubscriptionTier[];

describe('isBusinessWhiteLabel: the shop switch wins over the plan', () => {
  it('hides branding for a white-label shop on every plan', () => {
    for (const tier of [...TIERS, null, undefined]) {
      expect(isBusinessWhiteLabel(tier, true)).toBe(true);
      expect(getPoweredByHtml(tier, true)).toBe('');
    }
  });

  it('keeps today\'s result for a shop that is not white-label', () => {
    for (const tier of [...TIERS, null, undefined]) {
      expect(isBusinessWhiteLabel(tier, false)).toBe(isWhiteLabel(tier));
      expect(isBusinessWhiteLabel(tier, null)).toBe(isWhiteLabel(tier));
      expect(isBusinessWhiteLabel(tier)).toBe(isWhiteLabel(tier));
      expect(getPoweredByHtml(tier, false)).toBe(getPoweredByHtml(tier));
    }
    expect(getPoweredByHtml('free', false)).toContain('Powered by Waaiio');
  });

  it('agrees with the WhatsApp text and menu footers', () => {
    for (const tier of TIERS) for (const wl of [true, false, null]) {
      const hidden = isBusinessWhiteLabel(tier, wl);
      expect(getPoweredByFooter(tier, wl) === '').toBe(hidden);
      expect(getPoweredByInteractiveFooter(tier, wl) === undefined).toBe(hidden);
    }
  });
});

describe('receipt page', () => {
  const data = {
    referenceCode: 'WA-BK-1', businessName: 'Shop', businessLogo: null, serviceName: 'Cut', guestName: 'Ada',
    date: '2026-12-31', time: null, amount: 100, formattedAmount: '100', paymentGateway: null,
    isPaid: true, status: 'Paid', countryCode: 'GB', subscriptionTier: 'free',
  };
  const html = (isWhitelabel?: boolean) => renderToStaticMarkup(createElement(ReceiptClient, { data: { ...data, isWhitelabel } }));

  it('shows no Powered by for a white-label shop', () => {
    expect(html(true)).not.toContain('Powered by');
  });

  it('still shows Powered by for a shop that is not white-label', () => {
    expect(html(false)).toContain('Powered by Waaiio');
    expect(html(undefined)).toContain('Powered by Waaiio');
  });
});

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '__tests__' || entry.startsWith('.')) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) out.push(path);
  }
  return out;
}
const SOURCES = ['app', 'lib', 'components'].flatMap(d => sourceFiles(join(ROOT, d)))
  .map(path => ({ rel: relative(ROOT, path), text: readFileSync(path, 'utf8') }));

describe('no surface decides white-label from the plan alone', () => {
  it('only lib/whitelabel.ts calls isWhiteLabel()', () => {
    const hits = SOURCES.filter(f => f.rel !== 'lib/whitelabel.ts' && /\bisWhiteLabel\(/.test(f.text)).map(f => f.rel);
    expect(hits).toEqual([]);
  });

  it('nothing reads PRICING_TIERS[...].whitelabel outside the plan settings', () => {
    const allowed = new Set(['lib/whitelabel.ts', 'lib/constants.ts', 'lib/platformSettings.ts']);
    const hits = SOURCES.filter(f => !allowed.has(f.rel) && /PRICING_TIERS\[[^\]]+\]\??\.whitelabel/.test(f.text)).map(f => f.rel);
    expect(hits).toEqual([]);
  });

  it('every Premium-plan branding check also honours the shop switch', () => {
    const bad: string[] = [];
    for (const f of SOURCES) {
      f.text.split('\n').forEach((line, i) => {
        const tierCheck = /subscription(?:_t|T)ier\s*[!=]==\s*'business'/.test(line);
        const branding = /whitelabel\s*:|Powered by|waaiio\.com/i.test(line);
        if (tierCheck && branding && !/is_?[wW]hitelabel/.test(line)) bad.push(`${f.rel}:${i + 1}`);
      });
    }
    expect(bad).toEqual([]);
  });

  it('emails that honour the switch write no unconditional Waaiio line into their body', () => {
    // The email wrapper hides only its own footer: an HTML "Powered by Waaiio" or "— Waaiio"
    // line written into the body must check the switch itself (Graphify review of #1754).
    const EMAIL_BODY_BRAND = /(>\s*Powered by Waaiio\s*<|· Powered by Waaiio|<p>— Waaiio<\/p>)/;
    const bad: string[] = [];
    for (const f of SOURCES) {
      if (!/^(app\/api|lib)\//.test(f.rel) || f.rel === 'lib/whitelabel.ts') continue;
      if (!/isBusinessWhiteLabel|getPoweredByHtml/.test(f.text)) continue;
      f.text.split('\n').forEach((line, i) => {
        // Only one branch of a white-label ternary may hold the line: `wl ? '' : '...'` or `!wl ? '...' : ''`.
        const unguarded = line.replace(/\?\s*''\s*:\s*'[^']*'|\?\s*'[^']*'\s*:\s*''/g, '');
        if (EMAIL_BODY_BRAND.test(unguarded)) bad.push(`${f.rel}:${i + 1}`);
      });
    }
    expect(bad).toEqual([]);
  });

  it('no receipt or email is built with white-label hard-coded off', () => {
    const hits = SOURCES.filter(f => /^(app\/api|lib)\//.test(f.rel) && f.rel !== 'lib/constants.ts'
      && /whitelabel:\s*false\b/.test(f.text)).map(f => f.rel);
    expect(hits).toEqual([]);
  });

  it('getPoweredByHtml always gets the shop switch', () => {
    const bad: string[] = [];
    for (const f of SOURCES) {
      if (f.rel === 'lib/whitelabel.ts') continue;
      for (const m of f.text.matchAll(/getPoweredByHtml\(([^()]*(?:\([^()]*\))?[^()]*)\)/g)) {
        if (!/,/.test(m[1])) bad.push(`${f.rel}: ${m[0]}`);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('WhatsApp paths', () => {
  const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

  it('the executor fallback business lookup loads the white-label switch', () => {
    const src = read('lib/bot/bot.service.ts');
    const fallback = src.match(/let business: BusinessRecord \| null = _cachedBusiness;[\s\S]{0,400}?\.select\('([^']+)'\)/);
    expect(fallback?.[1].split(',').map(s => s.trim())).toContain('is_whitelabel');
  });

  it.each(['lib/bot/flows/loyalty.flow.ts', 'lib/bot/flows/payment.flow.ts', 'lib/bot/flows/reservation.flow.ts'])(
    '%s uses the translated Powered by line, not hard-coded English',
    file => {
      const src = read(file);
      expect(src).not.toContain("'_Powered by Waaiio_'");
      expect(src).toContain("getFlowCopy(ctx.copyLang, 'greeting.powered_by')");
    },
  );
});
