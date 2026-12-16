import type { Metadata } from 'next';
import { cache } from 'react';
import { createServiceClient } from '@/lib/supabase/service';
import { serializeJsonLd } from '@/lib/utils/json-ld';
import { loadPublicShop, NOTHING_TODAY_TEXT, type ShopProduct, type ShopResult } from '@/lib/shop/public-shop';
import { loadShopBusiness, siteUrl, type PublicShopBusiness } from './load';
import { Logo, MapPinIcon, NotAvailable, OrderButton, PageShell } from './shop-ui';
import CategoryPills from './CategoryPills';

/**
 * Web shop step 1 (#1201): a read-only shop page with "Order on WhatsApp".
 * No cart, no payment, no web checkout (step 2). Same ISR and public business view as /b/<slug>.
 */
export const revalidate = 30;

interface PageProps {
  params: Promise<{ slug: string }>;
}

const loadShopPage = cache(async (slug: string): Promise<{ business: PublicShopBusiness; shop: ShopResult & { kind: 'ok' } } | null> => {
  const business = await loadShopBusiness(slug);
  if (!business) return null;
  try {
    const shop = await loadPublicShop(createServiceClient(), business);
    return shop.kind === 'ok' ? { business, shop } : null;
  } catch {
    return null;
  }
});

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const page = await loadShopPage(slug);
  if (!page) return { title: 'Business Not Found | Waaiio' };

  const { business, shop } = page;
  const url = `${siteUrl()}/s/${slug}`;
  const desc = business.description || `See products and prices from ${business.name}, and order on WhatsApp.`;
  const firstPhoto = shop.sections.flatMap(s => s.products).find(p => p.images.length > 0)?.images[0];
  const image = business.logo_url || firstPhoto || `${siteUrl()}/opengraph-image`;
  return {
    title: `${business.name} — Shop | Waaiio`,
    description: desc,
    alternates: { canonical: url },
    openGraph: { title: `${business.name} — Shop`, description: desc, url, images: [{ url: image }] },
  };
}

function ProductCard({ product, slug }: { product: ShopProduct; slug: string }) {
  const photo = product.images[0];
  return (
    <li>
      <a href={`/s/${slug}/${product.id}`} className="group block rounded-[14px] focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-900 dark:focus-visible:ring-white">
        <div className="aspect-square overflow-hidden rounded-[14px] border border-gray-200 bg-gray-50 dark:border-gray-800 dark:bg-gray-900">
          {photo ? (
            <img src={photo} alt={product.name} loading="lazy" className="h-full w-full object-cover transition group-hover:opacity-90" />
          ) : (
            <div aria-hidden="true" className="flex h-full w-full items-center justify-center text-3xl font-medium text-gray-300 dark:text-gray-700">
              {product.name.charAt(0).toUpperCase()}
            </div>
          )}
        </div>
        <h3 className="mt-3 text-[15px] font-medium leading-snug text-gray-900 dark:text-gray-100">{product.name}</h3>
        <p className="mt-0.5 text-[15px] text-gray-600 dark:text-gray-400">
          {product.hasOptions ? `From ${product.price}` : product.price}
        </p>
      </a>
    </li>
  );
}

export default async function PublicShopPage({ params }: PageProps) {
  const { slug } = await params;
  const page = await loadShopPage(slug);
  if (!page) return <NotAvailable />;

  const { business, shop } = page;
  const products = shop.sections.flatMap(s => s.products);
  const url = `${siteUrl()}/s/${slug}`;
  const pills = shop.sections.map((s, i) => ({ id: `section-${i + 1}`, title: s.title }));

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: business.name,
    url,
    numberOfItems: products.length,
    itemListElement: products.map((p, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      url: `${url}/${p.id}`,
      item: {
        '@type': 'Product',
        name: p.name,
        ...(p.description ? { description: p.description } : {}),
        ...(p.images[0] ? { image: p.images[0] } : {}),
      },
    })),
  };

  return (
    <PageShell whiteLabel={shop.whiteLabel}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }} />

      <header className="mx-auto flex max-w-xl flex-col items-center px-4 pb-8 pt-10 text-center">
        <Logo name={business.name} url={business.logo_url} size="lg" />
        <h1 className="mt-4 text-3xl font-medium tracking-tight">{business.name}</h1>
        {business.description && (
          <p className="mt-2 text-base text-gray-600 dark:text-gray-400">{business.description}</p>
        )}
        {business.address && (
          <p className="mt-2 inline-flex items-center gap-1 text-sm text-gray-500 dark:text-gray-400">
            <MapPinIcon />
            <span>{business.address}</span>
          </p>
        )}
        <div className="mt-6">
          <OrderButton href={shop.orderUrl} />
        </div>
      </header>

      {products.length === 0 ? (
        <p className="px-4 py-10 text-center text-base text-gray-600 dark:text-gray-400">{NOTHING_TODAY_TEXT}</p>
      ) : (
        <>
          <CategoryPills items={pills} />
          <main className="mx-auto max-w-[1100px] px-4 pt-6">
            {shop.sections.map((section, i) => (
              <section key={pills[i].id} id={pills[i].id} className="mb-10 scroll-mt-20">
                <h2 className="mb-4 text-xl font-medium">{section.title}</h2>
                <ul className="grid grid-cols-2 gap-x-4 gap-y-8 md:grid-cols-3 lg:grid-cols-4">
                  {section.products.map((p) => (
                    <ProductCard key={p.id} product={p} slug={slug} />
                  ))}
                </ul>
              </section>
            ))}
          </main>
        </>
      )}
    </PageShell>
  );
}
