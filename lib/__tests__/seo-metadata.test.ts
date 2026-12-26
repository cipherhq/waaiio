/**
 * SEO metadata. Every public marketing page names itself as its canonical URL, and the root layout
 * sets no canonical (pages inherit it, so a root value made every page claim to be a copy of
 * the home page). Loads each page's real exported metadata.
 */
import { describe, it, expect, vi } from 'vitest';
import type { Metadata } from 'next';
import { existsSync, readdirSync, statSync } from 'fs';
import { join } from 'path';

vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => false }));
// next/font only works inside the Next compiler.
vi.mock('next/font/google', () => ({
  Inter: () => ({ variable: '', className: '' }),
  Mona_Sans: () => ({ className: '' }),
}));

type Loader = () => Promise<{ metadata: Metadata }>;

const MARKETING = join(process.cwd(), 'app', '(marketing)');
const BASE = process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com';

/** Strips the site origin so absolute and relative canonicals compare as paths ("" → "/"). */
const pathOf = (url: string | null | undefined) =>
  url == null ? null : url.replace(/^https?:\/\/(www\.)?waaiio\.com/, '').replace(BASE, '') || '/';

/** Every static marketing route (no [param] segments), found from the page files on disk. */
function marketingRoutes(dir = MARKETING, route = ''): Array<{ route: string; dir: string }> {
  const out: Array<{ route: string; dir: string }> = [];
  if (existsSync(join(dir, 'page.tsx'))) out.push({ route: route || '/', dir });
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory() && !entry.startsWith('[') && !entry.startsWith('_') && entry !== '__tests__') {
      out.push(...marketingRoutes(full, `${route}/${entry}`));
    }
  }
  return out;
}

type Mod = { metadata?: Metadata; generateMetadata?: () => Promise<Metadata> };
const metaOf = async (mod: Mod | null) =>
  mod?.metadata ?? (mod?.generateMetadata ? await mod.generateMetadata() : undefined);

/** Next merges metadata per field: the page's own field wins, else its folder's layout, else the marketing layout. */
async function effectiveMetadata(dir: string) {
  const page = await metaOf((await import(join(dir, 'page.tsx'))) as Mod);
  const layoutFile = join(dir, 'layout.tsx');
  const layout = dir !== MARKETING && existsSync(layoutFile) ? await metaOf((await import(layoutFile)) as Mod) : undefined;
  const marketing = await metaOf((await import(join(MARKETING, 'layout.tsx'))) as Mod);
  const robots = page?.robots ?? layout?.robots;
  return {
    canonical: (page?.alternates?.canonical ?? layout?.alternates?.canonical ?? null) as string | null,
    ogUrl: ((page?.openGraph ?? layout?.openGraph ?? marketing?.openGraph) as { url?: string } | undefined)?.url,
    noindex: typeof robots === 'object' && robots !== null && (robots as { index?: boolean }).index === false,
  };
}

const ROUTES = marketingRoutes();

describe('SEO canonical URLs', () => {
  it('root layout sets no site-wide canonical', async () => {
    const { metadata } = await import('@/app/layout');
    expect(metadata.alternates?.canonical).toBeUndefined();
  });

  it('finds the marketing pages on disk', () => {
    expect(ROUTES.map((r) => r.route)).toEqual(expect.arrayContaining(['/', '/features', '/help', '/pricing', '/data-deletion']));
  });

  // A new marketing page without its own canonical fails here (noindex pages may leave it out).
  it.each(ROUTES)('$route names itself as canonical', async ({ route, dir }) => {
    const { canonical, noindex } = await effectiveMetadata(dir);
    if (noindex && canonical === null) return;
    expect(pathOf(canonical)).toBe(route);
  });

  // Share cards: a page's og:url, when set, is its own canonical, never the home page.
  it.each(ROUTES)('$route share card links to the page itself', async ({ route, dir }) => {
    const { ogUrl } = await effectiveMetadata(dir);
    if (ogUrl !== undefined) expect(pathOf(ogUrl)).toBe(route);
  });

  it('every blog post names itself as canonical and share-card url', async () => {
    const { generateMetadata } = await import('@/app/(marketing)/blog/[slug]/page');
    const { BLOG_POSTS } = await import('@/app/(marketing)/blog/posts');
    for (const post of BLOG_POSTS) {
      const m = await generateMetadata({ params: Promise.resolve({ slug: post.slug }) });
      expect(pathOf(m.alternates?.canonical as string)).toBe(`/blog/${post.slug}`);
      expect(pathOf((m.openGraph as { url?: string }).url)).toBe(`/blog/${post.slug}`);
    }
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
  ['Delivery | Waaiio', () => import('@/app/(marketing)/delivery/page')],
  ['FAQ | Waaiio', () => import('@/app/(marketing)/faq/page')],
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
