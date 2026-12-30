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
    // Explicitly retain PDFKit's data (the sRGB colour profile) and its standard fonts
    // (js/standard-fonts/*.cjs, loaded by a runtime require since PDFKit 0.21) for every
    // current server route that can reach
    // a PDFKit generator, including dynamic send-confirmation paths.
    outputFileTracingIncludes: {
      '/api/receipts/generate': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/invoices/pdf/[id]': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/invoices/send': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/contracts/submit': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/webhook/meta-cloud': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/bookings/[id]/status': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/queue/call-next': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/queue/update': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/integrations/external-booking': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/payments/webhook': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/payments/stripe-webhook': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/payments/square-webhook': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/payments/paypal-webhook': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/webhooks/flutterwave': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/cron/payment-reconciliation': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/cron/retry-failed-charges': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
      '/api/dashboard/pending-transfers/[id]': ['./node_modules/pdfkit/js/data/**/*', './node_modules/pdfkit/js/standard-fonts/**/*'],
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
