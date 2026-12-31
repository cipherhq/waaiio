'use client';

import { useEffect, useState } from 'react';
import { isShopEligible } from '@/lib/shop/shop-eligibility';
import { publicShopUrl } from '@/lib/shop/shop-url';

/**
 * Overview card with the merchant's own online-shop link, under the WhatsApp link (Owner
 * 2026-12-24: every shop's dashboard surfaces its shop URL). The URL comes from publicShopUrl
 * (waaiio.shop/<slug> when NEXT_PUBLIC_SHOP_URL is set, else <app>/s/<slug>), the same helper the
 * Settings → Features storefront row uses. Shown only when the shop page would actually show
 * (isShopEligible: active, bot code, not suspended, ordering on, storefront switch not off), the
 * rule the Orders page already uses before sharing a store link.
 */
export function ShopLinkCard({ business, hasOrdering }: {
  business: {
    slug?: string | null;
    status: string | null | undefined;
    messaging_suspended?: boolean | null;
    bot_code?: string | null;
    metadata?: Record<string, unknown> | null;
  };
  hasOrdering: boolean;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);

  const eligible = !!business.slug && isShopEligible({
    status: business.status,
    messaging_suspended: business.messaging_suspended,
    bot_code: business.bot_code,
    web_shop_enabled: business.metadata?.web_shop_enabled,
    hasOrdering,
  });
  if (!eligible || !business.slug) return null;
  const link = publicShopUrl(business.slug);

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
    } catch { /* the link stays on screen to copy by hand */ }
  }
  // Same Share behaviour as the rider invite link: the phone's share sheet, or WhatsApp where the
  // browser has none.
  async function share() {
    if (typeof navigator.share === 'function') {
      try { await navigator.share({ url: link }); } catch { /* closed or refused: nothing to do */ }
      return;
    }
    window.open(`https://wa.me/?text=${encodeURIComponent(link)}`, '_blank', 'noopener,noreferrer');
  }

  return (
    <div data-testid="shop-link-card" className="mt-4 rounded-xl border border-gray-100 dark:border-gray-700 bg-gradient-to-br from-brand-50/50 to-white dark:from-brand-900/20 dark:to-gray-800 p-5">
      <div className="flex items-center gap-3">
        <div className="flex h-10 w-10 items-center justify-center rounded-full bg-brand/10">
          <svg aria-hidden="true" className="h-5 w-5 text-brand" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M16 11V7a4 4 0 00-8 0v4M5 9h14l1 12H4L5 9z" />
          </svg>
        </div>
        <div>
          <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Your Online Shop</h3>
          <p className="text-xs text-gray-500 dark:text-gray-400">Customers can shop from this link</p>
        </div>
      </div>
      <div className="mt-3 flex items-center gap-2">
        <a
          href={link}
          target="_blank"
          rel="noopener noreferrer"
          className="min-w-0 flex-1 truncate rounded-lg border border-gray-200 dark:border-gray-600 bg-white dark:bg-gray-700 px-3 py-2 text-xs text-gray-600 dark:text-gray-300 hover:underline"
        >
          {link}
        </a>
        <button
          type="button"
          onClick={copy}
          className="shrink-0 rounded-lg bg-brand px-3 py-2 text-xs font-semibold text-white hover:bg-brand-600 transition"
        >
          {copied ? 'Copied!' : 'Copy'}
        </button>
        <button
          type="button"
          onClick={share}
          className="shrink-0 rounded-lg border border-gray-200 dark:border-gray-600 px-3 py-2 text-xs font-semibold text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 transition"
        >
          Share
        </button>
      </div>
    </div>
  );
}
