'use client';

import { useEffect, useState } from 'react';

/** One plan's live commercial values for a country, as /api/public/pricing returns them. */
export interface LiveTierPricing {
  price: number;
  feeFlat: number;
  feePercentage: number;
}

export type LivePricing = Record<'free' | 'growth' | 'business', LiveTierPricing>;

export type PublicPricingState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'ready'; pricing: LivePricing; currencyCode: string | null };

/**
 * Live plan prices and Waaiio fees for a country, read from /api/public/pricing — the same endpoint the
 * pricing page and the sign-up wizard read, and the same per-country price and fee authority checkout uses.
 * Fails closed: while loading or when the endpoint fails, no price is available, so callers show nothing
 * rather than a hard-coded figure (price display fix, 2026-12-29).
 */
export function usePublicPricing(countryCode: string | null | undefined): PublicPricingState {
  const [state, setState] = useState<PublicPricingState>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    setState({ status: 'loading' });
    const country = encodeURIComponent((countryCode || 'NG').toUpperCase());
    fetch(`/api/public/pricing?country=${country}`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        const p = data?.country?.pricing;
        const valid = (t: unknown): t is LiveTierPricing =>
          !!t && typeof (t as LiveTierPricing).price === 'number'
          && typeof (t as LiveTierPricing).feeFlat === 'number'
          && typeof (t as LiveTierPricing).feePercentage === 'number';
        if (!p || !valid(p.free) || !valid(p.growth) || !valid(p.business)) throw new Error('Malformed');
        const currencyCode = typeof data.country.currencyCode === 'string' ? data.country.currencyCode : null;
        if (!cancelled) setState({ status: 'ready', pricing: { free: p.free, growth: p.growth, business: p.business }, currencyCode });
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'unavailable' });
      });
    return () => { cancelled = true; };
  }, [countryCode]);

  return state;
}
