/**
 * Host-scoped redirect/rewrite rules that move the web storefront to its own
 * home at waaiio.shop with clean URLs, while keeping old links working
 * (Owner 2026-12-24). Plain ESM (imported by next.config.mjs at build time and
 * by its test) so it is never bundled into the app and stays unit-testable.
 *
 * Target behaviour, once enabled:
 *   waaiio.shop/<slug>            → serves the storefront (app/s/[slug])
 *   waaiio.shop/<slug>/<product>  → serves the product page
 *   waaiio.com/s/<slug>...        → 308 to waaiio.shop/<slug>... (path + query kept)
 *   waaiio.shop/s/<slug>...       → 308 to the clean waaiio.shop/<slug>...
 *   waaiio.shop/                  → redirect to the app home (shop root is not a store)
 * Everything else on waaiio.shop (dashboard, marketing, /m/, /api, /b, /e, …)
 * keeps serving the app: the clean-slug rewrite is a *fallback*, so it only
 * fires for a path no real route matched.
 *
 * GATING: all of this is inert unless NEXT_PUBLIC_SHOP_URL is set to a valid
 * origin. Unset (the default, and the state until the Owner points DNS at
 * waaiio.shop and sets the env var) → empty rule sets → production unchanged.
 * The rules are also host-scoped to the production app/shop hosts, so preview,
 * staging and localhost never match even if the env var leaks in.
 */

function originOf(raw, fallback) {
  const value = (raw || fallback || '').trim();
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

/** The hostname and both apex/www variants for a host, for `has` host matching. */
function hostVariants(host) {
  const bare = host.replace(/^www\./, '');
  return Array.from(new Set([bare, `www.${bare}`]));
}

/** Resolved hosts/origins, or null when the shop domain is not configured. */
export function shopDomainConfig(env = process.env) {
  const shopOrigin = originOf(env.NEXT_PUBLIC_SHOP_URL, '');
  if (!shopOrigin) return null;
  const appOrigin = originOf(env.NEXT_PUBLIC_APP_URL, 'https://www.waaiio.com');
  if (!appOrigin) return null;

  const shopHost = new URL(shopOrigin).host;
  const appHost = new URL(appOrigin).host;
  // Don't emit self-referential rules if misconfigured to the same host.
  if (shopHost === appHost) return null;

  return {
    appOrigin,
    appHosts: hostVariants(appHost),
    shopOrigin,
    shopHost,
  };
}

/**
 * Permanent (308) redirects. Old app `/s/...` links move to the clean shop
 * address; any `/s/...` reached on the shop host is cleaned up; the shop root
 * goes to the app home.
 */
export function buildShopRedirects(env = process.env) {
  const cfg = shopDomainConfig(env);
  if (!cfg) return [];

  const redirects = [];

  // waaiio.com/s/<path> → waaiio.shop/<path>  (apex and www both forward).
  for (const host of cfg.appHosts) {
    redirects.push({
      source: '/s/:path*',
      destination: `${cfg.shopOrigin}/:path*`,
      permanent: true,
      has: [{ type: 'host', value: host }],
    });
  }

  // waaiio.shop/s/<path> → waaiio.shop/<path>  (keep shop URLs clean even if a
  // legacy /s/ link is opened on the shop host).
  redirects.push({
    source: '/s/:path*',
    destination: '/:path*',
    permanent: true,
    has: [{ type: 'host', value: cfg.shopHost }],
  });

  // waaiio.shop/ → app home (the shop root is not a storefront page).
  redirects.push({
    source: '/',
    destination: `${cfg.appOrigin}/`,
    permanent: false,
    has: [{ type: 'host', value: cfg.shopHost }],
  });

  return redirects;
}

/**
 * Fallback rewrites: on the shop host, a clean `/<slug>...` that matched no real
 * route serves the storefront route internally. Returned under the `fallback`
 * key, so filesystem and dynamic routes (dashboard, marketing, /m/, /b, /e, …)
 * are served first and are never rewritten.
 */
export function buildShopRewrites(env = process.env) {
  const cfg = shopDomainConfig(env);
  if (!cfg) return { fallback: [] };

  return {
    fallback: [
      {
        source: '/:path*',
        destination: '/s/:path*',
        has: [{ type: 'host', value: cfg.shopHost }],
      },
    ],
  };
}
