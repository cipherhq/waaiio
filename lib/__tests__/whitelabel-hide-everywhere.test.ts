/**
 * Owner decision 2027-01-01 ("Hide it everywhere"): white-label shops never show "Powered by
 * Waaiio" on any customer-facing page or email, including the ones that used to show it always
 * (check-in, pay link, forms, order page, booking form, sign-in code email, ...). Shops that are
 * not white-label look exactly as before. Builds on #1754 (the rule is `businesses.is_whitelabel`).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';

const ROOT = join(__dirname, '..', '..');

function sourceFiles(dir: string): { rel: string; text: string }[] {
  const out: { rel: string; text: string }[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '__tests__' || entry.startsWith('.')) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) { out.push(...sourceFiles(path)); continue; }
    if (!/\.(ts|tsx)$/.test(entry) || /\.test\.tsx?$/.test(entry)) continue;
    out.push({ rel: relative(ROOT, path), text: readFileSync(path, 'utf8') });
  }
  return out;
}
const SOURCES = ['app', 'lib', 'components'].flatMap(d => sourceFiles(join(ROOT, d)));

/**
 * Files that may carry the words without a shop check, each for a stated reason. Anything else
 * that writes "Powered by Waaiio" must check the shop's white-label switch.
 */
const NOT_SHOP_FACING: Record<string, string> = {
  'lib/whitelabel.ts': 'the helpers themselves',
  'lib/shop/public-shop.ts': 'the constant; app/s/[slug]/shop-ui.tsx shows it only when not white-label',
  'lib/pdf/localize-pdf.ts': 'PDF labels; every generator prints the footer only when not white-label',
  'lib/bot/flows/flow-localization.ts': 'copy key; callers use getPoweredByFooter or the switch',
  'app/api/whatsapp/flow-callback/onboarding.ts': 'welcome email to a new merchant from Waaiio itself',
  'lib/email/partner-templates.ts': 'reseller (partner) programme emails, not a shop customer',
  'app/dashboard/broadcasts/page.tsx': 'preview of the Meta template, whose footer Meta fixes',
  'lib/channels/capability-template-definitions.ts': 'Meta template definitions (fixed footer)',
  'lib/channels/provision-templates.ts': 'Meta template definitions (fixed footer)',
  'lib/channels/shared-approved-template-reference.ts': 'Meta template definitions (fixed footer)',
  'lib/channels/template-v2-definitions.ts': 'Meta template definitions (fixed footer)',
};
const SWITCH = /isBusinessWhiteLabel|getPoweredBy|is_?[wW]hitelabel|\.whitelabel\b|whiteLabel|useShopWhiteLabel|lookupBusinessWhiteLabel/;

describe('white-label: hide it everywhere (Owner 2027-01-01)', () => {
  it('every file that writes "Powered by Waaiio" checks the shop switch, or is listed with a reason', () => {
    const unchecked = SOURCES.filter(f =>
      !f.rel.startsWith('app/(marketing)/') && !(f.rel in NOT_SHOP_FACING)
      && f.text.split('\n').some(l => /Powered by (Waaiio|waaiio\.com)|powered by Waaiio/.test(l) && !/^\s*(\/\/|\*|\/\*)/.test(l))
      && !SWITCH.test(f.text),
    ).map(f => f.rel);
    expect(unchecked).toEqual([]);
  });

  it('the booking and event pages hide the Waaiio growth link for white-label shops', () => {
    for (const rel of ['app/b/[slug]/BookingForm.tsx', 'app/e/[slug]/EventPurchaseForm.tsx']) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      expect(src, rel).toMatch(/whiteLabel\?: boolean/);
      expect(src.match(/!business\.whiteLabel &&/g)?.length, rel).toBe(2);
    }
  });

  it('the sign-in and web-shop code emails pass the shop so the footer can follow its switch', () => {
    for (const rel of ['app/b/[slug]/BookingForm.tsx', 'app/e/[slug]/EventPurchaseForm.tsx']) {
      expect(readFileSync(join(ROOT, rel), 'utf8'), rel).toContain('JSON.stringify({ email: guestEmail.trim(), businessId: business.id })');
    }
    for (const rel of ['app/api/auth/email-otp/route.ts', 'app/api/web-shop/verify/send/route.ts']) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      expect(src, rel).toContain("${whiteLabel ? '' : '<p style=\"color: #ccc; font-size: 11px; margin-top: 24px;\">Powered by Waaiio</p>'}");
      expect(src, rel).toContain('whitelabel: whiteLabel }');
    }
  });

  it("a white-label shop's WhatsApp profile has no Waaiio line; others keep it", () => {
    const src = readFileSync(join(ROOT, 'lib/channels/after-connect.ts'), 'utf8');
    expect(src).toContain('about: whiteLabel ? shop.name : `${shop.name} — powered by Waaiio`');
  });
});

describe('lookupBusinessWhiteLabel', () => {
  type Row = Record<string, unknown> | null;
  const fakeClient = (tables: Record<string, Row>, fail = false) => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => { if (fail) throw new Error('down'); return { data: tables[table] ?? null }; },
        }),
      }),
    }),
  }) as never;

  it('follows the switch, keeps the Premium rule, and answers false on any gap', async () => {
    const { lookupBusinessWhiteLabel } = await import('@/lib/whitelabel-lookup');
    expect(await lookupBusinessWhiteLabel(fakeClient({ businesses: { subscription_tier: 'free', is_whitelabel: true } }), { businessId: 'b' })).toBe(true);
    expect(await lookupBusinessWhiteLabel(fakeClient({ businesses: { subscription_tier: 'business', is_whitelabel: false } }), { businessId: 'b' })).toBe(false);
    expect(await lookupBusinessWhiteLabel(fakeClient({ businesses: null }), { businessId: 'b' })).toBe(false);
    expect(await lookupBusinessWhiteLabel(fakeClient({}, true), { businessId: 'b' })).toBe(false);
    expect(await lookupBusinessWhiteLabel(fakeClient({}), {})).toBe(false);
    expect(await lookupBusinessWhiteLabel(
      fakeClient({ properties: { business_id: 'b' }, businesses: { subscription_tier: 'growth', is_whitelabel: true } }), { propertyId: 'p' },
    )).toBe(true);
  });
});

describe('GET /api/public/branding', () => {
  const lookup = vi.fn();
  beforeEach(() => {
    vi.resetModules();
    lookup.mockReset();
    vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: () => ({}) }));
    vi.doMock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
    vi.doMock('@/lib/whitelabel-lookup', () => ({ lookupBusinessWhiteLabel: lookup }));
  });
  const call = async (qs: string) => {
    const { GET } = await import('@/app/api/public/branding/route');
    const { NextRequest } = await import('next/server');
    const res = await GET(new NextRequest(`https://waaiio.test/api/public/branding${qs}`));
    return { status: res.status, body: await res.json() };
  };
  const ID = '11111111-2222-4333-8444-555555555555';

  it('returns only { whiteLabel } for a valid business or property id', async () => {
    lookup.mockResolvedValue(true);
    expect(await call(`?businessId=${ID}`)).toEqual({ status: 200, body: { whiteLabel: true } });
    expect(lookup).toHaveBeenLastCalledWith({}, { businessId: ID });
    expect(await call(`?propertyId=${ID}`)).toEqual({ status: 200, body: { whiteLabel: true } });
    expect(lookup).toHaveBeenLastCalledWith({}, { propertyId: ID });
  });

  it('answers false without a lookup for a missing or malformed id', async () => {
    expect(await call('')).toEqual({ status: 200, body: { whiteLabel: false } });
    expect(await call("?businessId=x'or'1")).toEqual({ status: 200, body: { whiteLabel: false } });
    expect(lookup).not.toHaveBeenCalled();
  });
});
