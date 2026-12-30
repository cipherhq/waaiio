import { withSentryConfig } from '@sentry/nextjs/config';
import { buildShopRedirects, buildShopRewrites } from './lib/shop/shop-domain-routing.mjs';

/** @type {import('next').NextConfig} */
const nextConfig = {
  typescript: {
    ignoreBuildErrors: false,
  },
  poweredBy: false,
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*.supabase.co',
        pathname: '/storage/v1/object/public/**',
      },
    ],
  },
  // Moved from experimental (stable in Next 15).
  serverExternalPackages: ['pdfkit'],
  experimental: {
    // Preserve Next 14 client router cache behaviour; revisit after launch.
    staleTimes: {
      dynamic: 30,
      static: 180,
    },
    // Retain PDFKit's data (the sRGB colour profile) and its standard fonts for every
    // server route. PDFKit 0.21 loads js/standard-fonts/*.cjs through a runtime
    // require that the file tracer cannot follow, and many routes reach a PDF
    // generator indirectly (payment confirmation -> post-completion -> receipt), so a
    // hand-kept route list goes stale. The two folders add about 190 KB per function.
    outputFileTracingIncludes: {
      '/**': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
    },
  },
  // Web storefront domain, waaiio.shop (Owner 2026-12-24). Inert until
  // NEXT_PUBLIC_SHOP_URL is set — see lib/shop/shop-domain-routing.mjs.
  async redirects() {
    return buildShopRedirects();
  },
  async rewrites() {
    return buildShopRewrites();
  },
  async headers() {
    return [
      {
        source: '/dashboard/chat',
        headers: [
          {
            key: 'Permissions-Policy',
            value: 'microphone=(self)',
          },
        ],
      },
      // Cache static marketing pages at CDN edge (revalidate every 60s). Not /help: it says whether own
      // numbers are open, so it is never cached.
      {
        source: '/(about|pricing|contact|features|directory|privacy|terms|dpa|cookies|acceptable-use)',
        headers: [
          { key: 'Cache-Control', value: 'public, s-maxage=60, stale-while-revalidate=300' },
        ],
      },
      // Cache static assets aggressively (1 year, immutable — hashed filenames)
      {
        source: '/_next/static/:path*',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
        ],
      },
      // Cache public API responses briefly at edge
      {
        source: '/api/directory',
        headers: [
          { key: 'Cache-Control', value: 'public, s-maxage=30, stale-while-revalidate=120' },
        ],
      },
      {
        source: '/api/faq',
        headers: [
          { key: 'Cache-Control', value: 'public, s-maxage=60, stale-while-revalidate=300' },
        ],
      },
      {
        source: '/api/health',
        headers: [
          { key: 'Cache-Control', value: 'no-store, no-cache, must-revalidate' },
        ],
      },
      // Cache OG image generation (expensive PNG, immutable content)
      {
        source: '/api/tickets/image',
        headers: [
          { key: 'Cache-Control', value: 'public, s-maxage=3600, stale-while-revalidate=86400' },
        ],
      },
      {
        source: '/api/receipts/image',
        headers: [
          { key: 'Cache-Control', value: 'public, s-maxage=3600, stale-while-revalidate=86400' },
        ],
      },
      // Cache public event/booking APIs
      {
        source: '/api/events/public/:path*',
        headers: [
          { key: 'Cache-Control', value: 'public, s-maxage=10, stale-while-revalidate=30' },
        ],
      },
      {
        source: '/api/bookings/public/:path*',
        headers: [
          { key: 'Cache-Control', value: 'public, s-maxage=10, stale-while-revalidate=30' },
        ],
      },
      // New legal pages
      {
        source: '/(dmca|refund-policy|aml-kyc|do-not-sell)',
        headers: [
          { key: 'Cache-Control', value: 'public, s-maxage=60, stale-while-revalidate=300' },
        ],
      },
    ];
  },
};

export default withSentryConfig(nextConfig, {
  silent: true,
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
});
