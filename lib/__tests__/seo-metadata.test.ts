/**
 * SEO metadata. Every public marketing page names itself as its canonical URL, and the root layout
 * sets no canonical (pages inherit it, so a root value made every page claim to be a copy of
 * the home page). Loads each page's real exported metadata.
 */
import { describe, it, expect, vi } from 'vitest';
import type { Metadata } from 'next';

vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => false }));
// next/font only works inside the Next compiler.
vi.mock('next/font/google', () => ({ Inter: () => ({ variable: '', className: '' }) }));

const canonicalOf = (m: Metadata) => (m.alternates?.canonical ?? null) as string | null;

type Loader = () => Promise<{ metadata: Metadata }>;
const STATIC_PAGES: Array<[string, Loader]> = [
  ['/about', () => import('@/app/(marketing)/about/page')],
  ['/acceptable-use', () => import('@/app/(marketing)/acceptable-use/page')],
  ['/aml-kyc', () => import('@/app/(marketing)/aml-kyc/page')],
  ['/contact', () => import('@/app/(marketing)/contact/page')],
  ['/cookies', () => import('@/app/(marketing)/cookies/page')],
  ['/dmca', () => import('@/app/(marketing)/dmca/page')],
  ['/do-not-sell', () => import('@/app/(marketing)/do-not-sell/page')],
  ['/dpa', () => import('@/app/(marketing)/dpa/page')],
  ['/features', () => import('@/app/(marketing)/features/page')],
  ['/launch', () => import('@/app/(marketing)/launch/page')],
  ['/privacy', () => import('@/app/(marketing)/privacy/page')],
  ['/refund-policy', () => import('@/app/(marketing)/refund-policy/page')],
  ['/terms', () => import('@/app/(marketing)/terms/page')],
  ['/help', () => import('@/app/(marketing)/help/layout')],
  ['/pricing', () => import('@/app/(marketing)/pricing/layout')],
  ['/directory', () => import('@/app/(marketing)/directory/layout')],
  ['/blog', () => import('@/app/(marketing)/blog/page')],
];

describe('SEO canonical URLs', () => {
  it('root layout sets no site-wide canonical', async () => {
    const { metadata } = await import('@/app/layout');
    expect(metadata.alternates?.canonical).toBeUndefined();
  });

  it.each(STATIC_PAGES)('%s names itself as canonical', async (path, load) => {
    const { metadata } = await load();
    expect(canonicalOf(metadata)).toBe(path);
  });

  it('/white-label names itself as canonical', async () => {
    const { generateMetadata } = await import('@/app/(marketing)/white-label/page');
    expect(canonicalOf(await generateMetadata())).toBe('/white-label');
  });
});

// Owner 2026-12-08: every marketing page title is "<Page> | Waaiio".
const TITLES: Array<[string, Loader]> = [
  ['Your Business, Running on WhatsApp | Waaiio', () => import('@/app/(marketing)/page')],
  ['About | Waaiio', () => import('@/app/(marketing)/about/page')],
  ['Acceptable Use Policy | Waaiio', () => import('@/app/(marketing)/acceptable-use/page')],
  ['Anti-Money Laundering & KYC Policy | Waaiio', () => import('@/app/(marketing)/aml-kyc/page')],
  ['Contact Us | Waaiio', () => import('@/app/(marketing)/contact/page')],
  ['Cookie Policy | Waaiio', () => import('@/app/(marketing)/cookies/page')],
  ['Data Deletion | Waaiio', () => import('@/app/(marketing)/data-deletion/page')],
  ['DMCA / IP Takedown Policy | Waaiio', () => import('@/app/(marketing)/dmca/page')],
  ['Do Not Sell My Personal Information | Waaiio', () => import('@/app/(marketing)/do-not-sell/page')],
  ['Data Processing Agreement | Waaiio', () => import('@/app/(marketing)/dpa/page')],
  ['Features | Waaiio', () => import('@/app/(marketing)/features/page')],
  ['Get Notified on WhatsApp When We Launch | Waaiio', () => import('@/app/(marketing)/launch/page')],
  ['Privacy Policy | Waaiio', () => import('@/app/(marketing)/privacy/page')],
  ['Refund Policy | Waaiio', () => import('@/app/(marketing)/refund-policy/page')],
  ['Partner Setup | Waaiio', () => import('@/app/(marketing)/reseller-setup/page')],
  ['Terms of Service | Waaiio', () => import('@/app/(marketing)/terms/page')],
  ['Help Center | Waaiio', () => import('@/app/(marketing)/help/layout')],
  ['Pricing | Waaiio', () => import('@/app/(marketing)/pricing/layout')],
  ['Business Directory | Waaiio', () => import('@/app/(marketing)/directory/layout')],
  ['Blog | Waaiio', () => import('@/app/(marketing)/blog/page')],
];

describe('SEO page titles', () => {
  it.each(TITLES)('title is "%s"', async (title, load) => {
    const { metadata } = await load();
    expect(metadata.title).toEqual({ absolute: title });
  });

  it('/white-label title', async () => {
    const { generateMetadata } = await import('@/app/(marketing)/white-label/page');
    expect((await generateMetadata()).title).toEqual({ absolute: 'White Label | Waaiio' });
  });

  it('blog post title', async () => {
    const { generateMetadata } = await import('@/app/(marketing)/blog/[slug]/page');
    const { BLOG_POSTS } = await import('@/app/(marketing)/blog/posts');
    const post = BLOG_POSTS[0];
    const m = await generateMetadata({ params: Promise.resolve({ slug: post.slug }) });
    expect(m.title).toEqual({ absolute: `${post.title} | Waaiio` });
  });
});

describe('Home page schema and llms.txt', () => {
  it('Organization schema does not list Ghana until it launches', async () => {
    const { default: HomePage } = await import('@/app/(marketing)/page');
    const tree = (await HomePage()) as { props: { children: Array<{ type: unknown; props: Record<string, any> }> } };
    const schemas = tree.props.children
      .filter((c) => c.type === 'script')
      .map((c) => JSON.parse(c.props.dangerouslySetInnerHTML.__html));
    const org = schemas.find((s) => s['@type'] === 'Organization');
    const names = org.areaServed.map((c: { name: string }) => c.name);
    expect(names).toEqual(['United States', 'Canada', 'Nigeria', 'United Kingdom']);
  });

  it('llms.txt and /features name no fixed capability count', async () => {
    const { llmsText } = await import('@/app/llms.txt/content');
    expect(llmsText(false, [])).not.toMatch(/\b\d+ Capabilities\b/);
    const { metadata } = await import('@/app/(marketing)/features/page');
    expect(String(metadata.description)).not.toMatch(/\b\d+ capabilities\b/i);
  });
});
