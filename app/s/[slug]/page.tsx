import type { Metadata } from 'next';
import { cache } from 'react';
import { createServiceClient } from '@/lib/supabase/service';
import { serializeJsonLd } from '@/lib/utils/json-ld';
import { loadPublicShop, NOTHING_TODAY_TEXT, productUrlId, type ShopProduct, type ShopResult } from '@/lib/shop/public-shop';
import { loadShopBusiness, siteUrl, type PublicShopBusiness } from './load';
import { publicShopUrl } from '@/lib/shop/shop-url';
import { Logo, MapPinIcon, NotAvailable, OrderButton, PageShell } from './shop-ui';
import { WhatsappOnlyNotice } from '@/components/storefront/WhatsappOnlyNotice';
import CategoryPills from './CategoryPills';
import { CartFloatingButton, CartTopBarButton, ShopCardCartAction, type CartProduct } from './web-cart-ui';
import { loadWebShopConfig } from '@/lib/shop/web-shop-config';
import type { WebShopConfig } from '@/lib/shop/web-shop-types';
import { loadPublicFaqs, type PublicFaq } from '@/lib/shop/public-faqs';
import ShopQuestions from '@/components/storefront/ShopQuestions';

/**
 * Web shop (#1201): shop page with ISR. Step 2 adds a cart for shops that can take orders online
 * (loadWebShopConfig). Add-on facts for every product come from the same single read as the
 * products (loadPublicShop), so each card knows whether it is a quick add, needs options, or is
 * WhatsApp only.
 */
export const revalidate = 30;

interface PageProps {
  params: Promise<{ slug: string }>;
}

/** The storefront OFF landing copy for /s/ (Owner-approved wording, #1557 F3/F5). */
const SHOP_OFF_MESSAGE = 'This shop is currently accepting orders on WhatsApp only.';
const SHOP_OFF_BUTTON = 'Order on WhatsApp';

type ShopPage =
  | { kind: 'ok'; business: PublicShopBusiness; shop: ShopResult & { kind: 'ok' }; webConfig: WebShopConfig | null; faqs: PublicFaq[] }
  | { kind: 'off'; business: PublicShopBusiness; orderUrl: string }
  | null;

const loadShopPage = cache(async (slug: string): Promise<ShopPage> => {
  const business = await loadShopBusiness(slug);
  if (!business) return null;
  const service = createServiceClient();
  try {
    const shop = await loadPublicShop(service, business);
    // Merchant turned the storefront off: WhatsApp-only landing, not "Not Found" (#1557 F3).
    if (shop.kind === 'off') return { kind: 'off', business, orderUrl: shop.orderUrl };
    if (shop.kind !== 'ok') return null;
    // FAQs (#1723 F1, F5): only for a shop page that renders; a failed read is an empty list, never "Not Found".
    const [webConfig, faqs] = await Promise.all([
      loadWebShopConfig(service, business, slug, shop.orderUrl),
      loadPublicFaqs(service, business.id),
    ]);
    return { kind: 'ok', business, shop, webConfig, faqs };
  } catch {
    return null;
  }
});

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug } = await params;
  const page = await loadShopPage(slug);
  if (!page) return { title: 'Business Not Found | Waaiio' };
  if (page.kind === 'off') {
    return {
      title: `${page.business.name} — Shop | Waaiio`,
      description: `${page.business.name} is accepting orders on WhatsApp.`,
      alternates: { canonical: publicShopUrl(slug) },
    };
  }

  const { business, shop } = page;
  const url = publicShopUrl(slug);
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

function toCartProduct(p: ShopProduct): CartProduct {
  return { id: p.id, name: p.name, imageUrl: p.images[0] || null, cart: p.cart };
}

function ProductCard({ product, slug, config }: { product: ShopProduct; slug: string; config: WebShopConfig | null }) {
  const photo = product.images[0];
  return (
    <li>
      <a href={`/s/${slug}/${productUrlId(product)}`} className="group block rounded-[14px] focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-900 dark:focus-visible:ring-white">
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
      {config && product.cart.mode !== 'whatsapp' && (
        <div className="mt-2">
          <ShopCardCartAction product={toCartProduct(product)} config={config} />
        </div>
      )}
    </li>
  );
}

export default async function PublicShopPage({ params }: PageProps) {
  const { slug } = await params;
  const page = await loadShopPage(slug);
  if (!page) return <NotAvailable />;
  if (page.kind === 'off') {
    return (
      <WhatsappOnlyNotice
        businessName={page.business.name}
        logoUrl={page.business.logo_url}
        message={SHOP_OFF_MESSAGE}
        buttonLabel={SHOP_OFF_BUTTON}
        whatsappUrl={page.orderUrl}
      />
    );
  }

  const { business, shop, webConfig, faqs } = page;
  const products = shop.sections.flatMap(s => s.products);
  const url = publicShopUrl(slug);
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
      url: `${url}/${productUrlId(p)}`,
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

      {webConfig && (
        <div className="mx-auto flex max-w-[1100px] items-center justify-end px-4 pt-3">
          <CartTopBarButton config={webConfig} />
        </div>
      )}

      <header className={`mx-auto flex max-w-xl flex-col items-center px-4 pb-8 text-center ${webConfig ? 'pt-2' : 'pt-10'}`}>
        <Logo name={business.name} url={business.logo_url} size="lg" />
        <h1 className="mt-4 text-3xl font-medium tracking-tight">{business.name}</h1>
        {business.description && (
          <p className="mt-2 text-base text-gray-600 dark:text-gray-400">{business.description}</p>
        )}
        {business.address && (
          <p className="mt-2 inline-flex items-center gap-1 text-sm text-gray-600 dark:text-gray-400">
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
                    <ProductCard key={p.id} product={p} slug={slug} config={webConfig} />
                  ))}
                </ul>
              </section>
            ))}
          </main>
        </>
      )}

      <ShopQuestions faqs={faqs} tone="adaptive" className="mx-auto max-w-[1100px] px-4 pb-10 pt-4" />

      {webConfig && <CartFloatingButton config={webConfig} />}
    </PageShell>
  );
}
