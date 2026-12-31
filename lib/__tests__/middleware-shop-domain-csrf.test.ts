/**
 * Web-shop checkout on the storefront domain (waaiio.shop) must pass the middleware's CSRF
 * origin check. Before this fix every POST from waaiio.shop (checkout quote, cart stock,
 * cookie consent) answered 403 "Forbidden", so customers could not check out on the web.
 * Unknown origins must still be refused, and nothing widens when the shop domain is unset.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

// Requests that pass the origin check go on to the session refresh; give it a signed-out user.
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: null } }) } }),
}));

let n = 0;

async function post(url: string, origin: string) {
  vi.resetModules();
  const { middleware } = await import('@/middleware');
  return middleware(new NextRequest(url, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'x-forwarded-for': `198.51.100.${++n}` },
    body: '{}',
  }));
}

const QUOTE = 'https://waaiio.shop/api/web-shop/checkout/quote';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('CSRF origin check and the storefront domain', () => {
  it('lets a checkout POST from the configured shop domain through', async () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'https://waaiio.shop');
    const res = await post(QUOTE, 'https://waaiio.shop');
    expect(res.status).not.toBe(403);
  });

  it('also accepts the www twin of the shop domain', async () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'https://waaiio.shop/');
    const res = await post(QUOTE, 'https://www.waaiio.shop');
    expect(res.status).not.toBe(403);
  });

  it('accepts a staging shop domain when that is the configured one', async () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'https://staging.waaiio.shop');
    const res = await post('https://staging.waaiio.shop/api/web-shop/cart/stock', 'https://staging.waaiio.shop');
    expect(res.status).not.toBe(403);
  });

  it('still refuses an unknown origin', async () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'https://waaiio.shop');
    const res = await post(QUOTE, 'https://evil.example');
    expect(res.status).toBe(403);
  });

  it('refuses the shop domain when the shop domain is not configured', async () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', '');
    const res = await post(QUOTE, 'https://waaiio.shop');
    expect(res.status).toBe(403);
  });

  it('adds nothing for a malformed or non-https value', async () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'http://waaiio.shop');
    expect((await post(QUOTE, 'http://waaiio.shop')).status).toBe(403);
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'not a url');
    expect((await post(QUOTE, 'https://waaiio.shop')).status).toBe(403);
  });
});
