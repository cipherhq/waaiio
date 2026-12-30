import type { Metadata } from 'next';
import { cache } from 'react';
import { permanentRedirect } from 'next/navigation';
import { createServiceClient } from '@/lib/supabase/service';
import { serializeJsonLd } from '@/lib/utils/json-ld';
import { loadPublicProduct, productUrlId, type ProductResult } from '@/lib/shop/public-shop';
import { loadShopBusiness, siteUrl, type PublicShopBusiness } from '../load';
import { publicShopUrl } from '@/lib/shop/shop-url';
import { NotAvailable, OrderButton, PageShell } from '../shop-ui';
import PhotoCarousel from './PhotoCarousel';
import { CartFloatingButton, CartTopBarButton, ProductCartPicker } from '../web-cart-ui';
import { loadWebShopConfig } from '@/lib/shop/web-shop-config';
import type { WebShopConfig } from '@/lib/shop/web-shop-types';

/**
 * Web shop step 1 (#1201): one product, /s/<slug>/<productId>. The product is shown only when it
 * is in this business's shop today (same eligibility and availability rules as /s/<slug>);
 * anything else gets the neutral unavailable page. Step 2 (WS-C3/WS-C4): when the shop takes
 * orders online and the product can be bought online, the page offers variant, add-on and
 * quantity choices and "Add to cart"; "Order on WhatsApp" always stays.
 */
export const revalidate = 30;

interface PageProps {
  params: Promise<{ slug: string; product: string }>;
}

const loadProductPage = cache(async (slug: string, productId: string): Promise<{
  business: PublicShopBusiness;
  result: ProductResult & { kind: 'ok' };
  webConfig: WebShopConfig | null;
} | null> => {
  const business = await loadShopBusiness(slug);
  if (!business) return null;
  try {
    const service = createServiceClient();
    const result = await loadPublicProduct(service, business, productId);
    if (result.kind !== 'ok') return null;
    const webConfig = await loadWebShopConfig(service, business, slug, result.orderUrl);
    return { business, result, webConfig };
  } catch {
    return null;
  }
});

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { slug, product: productId } = await params;
  const page = await loadProductPage(slug, productId);
  if (!page) return { title: 'Business Not Found | Waaiio' };

  const { business, result: { product } } = page;
  const url = publicShopUrl(slug, productUrlId(product));
  const desc = product.description || `${product.name} from ${business.name}. Order on WhatsApp.`;
  const image = product.images[0] || business.logo_url || `${siteUrl()}/opengraph-image`;
  return {
    title: `${product.name} — ${business.name} | Waaiio`,
    description: desc,
    alternates: { canonical: url },
    openGraph: { title: `${product.name} — ${business.name}`, description: desc, url, images: [{ url: image }] },
  };
}

export default async function PublicProductPage({ params }: PageProps) {
  const { slug, product: productId } = await params;
  const page = await loadProductPage(slug, productId);
  if (!page) return <NotAvailable />;

  const { business, webConfig, result: { product, orderUrl, whiteLabel } } = page;

  // One canonical URL per product: an old or bookmarked UUID link (or any non-slug form) is sent
  // to the product's slug URL with a permanent redirect (#1550). A product with no slug yet keeps
  // rendering at its id.
  const canonicalId = productUrlId(product);
  if (productId !== canonicalId) permanentRedirect(`/s/${slug}/${canonicalId}`);
  const showPicker = !!webConfig && product.cart.mode !== 'whatsapp';

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    url: publicShopUrl(slug, canonicalId),
    ...(product.description ? { description: product.description } : {}),
    ...(product.images.length > 0 ? { image: product.images } : {}),
    ...(product.category ? { category: product.category } : {}),
    brand: { '@type': 'Brand', name: business.name },
  };

  return (
    <PageShell whiteLabel={whiteLabel}>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }} />
      <div className="mx-auto max-w-xl px-4 pt-4">
        <div className="flex items-center justify-between gap-3">
          <a
            href={`/s/${slug}`}
            className="inline-flex min-h-[44px] items-center text-[15px] font-medium text-gray-700 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white"
          >
            ← {business.name}
          </a>
          {webConfig && <CartTopBarButton config={webConfig} />}
        </div>

        <div className="mt-2">
          <PhotoCarousel images={product.images} name={product.name} />
        </div>

        <div className="mt-6">
          {product.category && (
            <p className="text-sm text-gray-600 dark:text-gray-400">{product.category}</p>
          )}
          <h1 className="mt-1 text-3xl font-medium tracking-tight">{product.name}</h1>
          <p className="mt-2 text-xl text-gray-900 dark:text-gray-100">
            {product.hasOptions ? `From ${product.price}` : product.price}
          </p>
          {product.description && (
            <p className="mt-4 whitespace-pre-line text-base leading-relaxed text-gray-700 dark:text-gray-300">{product.description}</p>
          )}
        </div>

        {showPicker && webConfig && (
          <ProductCartPicker
            product={{ id: product.id, name: product.name, imageUrl: product.images[0] || null, cart: product.cart }}
            config={webConfig}
          />
        )}

        {!showPicker && product.options.length > 0 && (
          <section className="mt-8">
            <h2 className="text-base font-medium">{product.optionsHeading}</h2>
            <ul className="mt-3 divide-y divide-gray-200 rounded-[14px] border border-gray-200 dark:divide-gray-800 dark:border-gray-800">
              {product.options.map((o, i) => (
                <li key={i} className="flex min-h-[48px] items-center justify-between gap-4 px-4 py-3 text-[15px]">
                  <span>{o.label}</span>
                  <span className="font-medium">{o.price}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        <div className="mt-8">
          <OrderButton href={orderUrl} wide />
        </div>
      </div>
      {webConfig && <CartFloatingButton config={webConfig} />}
    </PageShell>
  );
}
