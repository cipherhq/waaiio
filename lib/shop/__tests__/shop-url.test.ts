/**
 * Canonical storefront URL helper (Owner 2026-12-24). Proves the config gate:
 * with NEXT_PUBLIC_SHOP_URL unset, URLs are the unchanged `<app>/s/<slug>` form;
 * with it set, they are the clean `waaiio.shop/<slug>` form.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { publicShopUrl, shopOrigin } from '../shop-url';

const SHOP = 'NEXT_PUBLIC_SHOP_URL';
const APP = 'NEXT_PUBLIC_APP_URL';

describe('shop-url', () => {
  let savedShop: string | undefined;
  let savedApp: string | undefined;

  beforeEach(() => {
    savedShop = process.env[SHOP];
    savedApp = process.env[APP];
    delete process.env[SHOP];
    delete process.env[APP];
  });
  afterEach(() => {
    if (savedShop === undefined) delete process.env[SHOP]; else process.env[SHOP] = savedShop;
    if (savedApp === undefined) delete process.env[APP]; else process.env[APP] = savedApp;
  });

  describe('shop domain not configured (default, production today)', () => {
    it('uses <app>/s/<slug>, defaulting the app origin to www.waaiio.com', () => {
      expect(publicShopUrl('scent-house')).toBe('https://www.waaiio.com/s/scent-house');
      expect(publicShopUrl('scent-house', 'rose-oud')).toBe('https://www.waaiio.com/s/scent-house/rose-oud');
      expect(shopOrigin()).toBe('https://www.waaiio.com');
    });

    it('honours NEXT_PUBLIC_APP_URL for the app origin', () => {
      process.env[APP] = 'https://waaiiostaging.vercel.app';
      expect(publicShopUrl('scent-house')).toBe('https://waaiiostaging.vercel.app/s/scent-house');
      expect(shopOrigin()).toBe('https://waaiiostaging.vercel.app');
    });

    it('treats a malformed NEXT_PUBLIC_SHOP_URL as not configured', () => {
      process.env[SHOP] = 'not a url';
      expect(publicShopUrl('scent-house')).toBe('https://www.waaiio.com/s/scent-house');
      expect(shopOrigin()).toBe('https://www.waaiio.com');
    });
  });

  describe('shop domain configured', () => {
    beforeEach(() => { process.env[SHOP] = 'https://waaiio.shop'; });

    it('uses clean waaiio.shop/<slug> and waaiio.shop/<slug>/<product>', () => {
      expect(publicShopUrl('scent-house')).toBe('https://waaiio.shop/scent-house');
      expect(publicShopUrl('scent-house', 'rose-oud')).toBe('https://waaiio.shop/scent-house/rose-oud');
      expect(shopOrigin()).toBe('https://waaiio.shop');
    });

    it('normalises a trailing slash', () => {
      process.env[SHOP] = 'https://waaiio.shop/';
      expect(publicShopUrl('scent-house')).toBe('https://waaiio.shop/scent-house');
    });
  });
});
