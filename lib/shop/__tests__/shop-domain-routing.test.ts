/**
 * next.config host-scoped redirect/rewrite rules for the waaiio.shop storefront
 * domain (Owner 2026-12-24). Env is passed explicitly, so these are pure.
 */
import { describe, expect, it } from 'vitest';
import {
  buildShopRedirects,
  buildShopRewrites,
  shopDomainConfig,
} from '../shop-domain-routing.mjs';

const enabled = {
  NEXT_PUBLIC_SHOP_URL: 'https://waaiio.shop',
  NEXT_PUBLIC_APP_URL: 'https://www.waaiio.com',
} as unknown as NodeJS.ProcessEnv;

describe('shop-domain-routing — gating', () => {
  it('is inert when NEXT_PUBLIC_SHOP_URL is unset', () => {
    const env = { NEXT_PUBLIC_APP_URL: 'https://www.waaiio.com' } as unknown as NodeJS.ProcessEnv;
    expect(shopDomainConfig(env)).toBeNull();
    expect(buildShopRedirects(env)).toEqual([]);
    expect(buildShopRewrites(env)).toEqual({ fallback: [] });
  });

  it('is inert when the shop URL is malformed', () => {
    const env = { NEXT_PUBLIC_SHOP_URL: 'nonsense', NEXT_PUBLIC_APP_URL: 'https://www.waaiio.com' } as unknown as NodeJS.ProcessEnv;
    expect(shopDomainConfig(env)).toBeNull();
    expect(buildShopRedirects(env)).toEqual([]);
  });

  it('is inert when shop and app resolve to the same host', () => {
    const env = { NEXT_PUBLIC_SHOP_URL: 'https://www.waaiio.com', NEXT_PUBLIC_APP_URL: 'https://www.waaiio.com' } as unknown as NodeJS.ProcessEnv;
    expect(shopDomainConfig(env)).toBeNull();
  });
});

describe('shop-domain-routing — enabled', () => {
  it('resolves hosts with apex + www app variants', () => {
    const cfg = shopDomainConfig(enabled);
    expect(cfg).not.toBeNull();
    expect(cfg!.shopHost).toBe('waaiio.shop');
    expect(cfg!.appHosts).toEqual(['waaiio.com', 'www.waaiio.com']);
  });

  it('forwards waaiio.com/s/* (apex and www) to the clean shop address, 308', () => {
    const redirects = buildShopRedirects(enabled);
    const toShop = redirects.filter(r => r.destination === 'https://waaiio.shop/:path*');
    expect(toShop).toHaveLength(2);
    for (const r of toShop) {
      expect(r.source).toBe('/s/:path*');
      expect(r.permanent).toBe(true);
    }
    expect(toShop.map(r => r.has?.[0].value).sort()).toEqual(['waaiio.com', 'www.waaiio.com']);
  });

  it('cleans /s/* on the shop host itself and sends the shop root to the app home', () => {
    const redirects = buildShopRedirects(enabled);
    const cleanOnShop = redirects.find(
      r => r.source === '/s/:path*' && r.destination === '/:path*',
    );
    expect(cleanOnShop).toMatchObject({ permanent: true, has: [{ type: 'host', value: 'waaiio.shop' }] });

    const root = redirects.find(r => r.source === '/');
    expect(root).toMatchObject({
      destination: 'https://www.waaiio.com/',
      has: [{ type: 'host', value: 'waaiio.shop' }],
    });
  });

  it('rewrites unmatched clean paths on the shop host to the storefront route (fallback only)', () => {
    const { fallback } = buildShopRewrites(enabled);
    expect(fallback).toEqual([
      { source: '/:path*', destination: '/s/:path*', has: [{ type: 'host', value: 'waaiio.shop' }] },
    ]);
  });
});
