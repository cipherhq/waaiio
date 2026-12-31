// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ShopLinkCard } from '../ShopLinkCard';

const base = {
  slug: 'ada-styles',
  status: 'active',
  messaging_suspended: false,
  bot_code: 'ADASTY',
  metadata: {} as Record<string, unknown>,
};

beforeEach(() => { vi.stubEnv('NEXT_PUBLIC_SHOP_URL', 'https://waaiio.shop'); });
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('overview online shop link', () => {
  it('shows the waaiio.shop link with Copy and Share', async () => {
    const writeText = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    render(<ShopLinkCard business={base} hasOrdering />);
    const link = screen.getByRole('link', { name: 'https://waaiio.shop/ada-styles' });
    expect(link.getAttribute('href')).toBe('https://waaiio.shop/ada-styles');
    expect(screen.getByText('Your Online Shop')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://waaiio.shop/ada-styles'));
    expect(await screen.findByRole('button', { name: 'Copied!' })).toBeTruthy();
  });

  it('Share uses the phone share sheet when there is one', async () => {
    const share = vi.fn(async () => {});
    vi.stubGlobal('navigator', { ...navigator, share });
    render(<ShopLinkCard business={base} hasOrdering />);
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    await waitFor(() => expect(share).toHaveBeenCalledWith({ url: 'https://waaiio.shop/ada-styles' }));
  });

  it('Share falls back to WhatsApp when the browser has no share sheet', () => {
    vi.stubGlobal('navigator', { ...navigator, share: undefined });
    const open = vi.fn();
    vi.stubGlobal('open', open);
    render(<ShopLinkCard business={base} hasOrdering />);
    fireEvent.click(screen.getByRole('button', { name: 'Share' }));
    expect(open).toHaveBeenCalledWith(
      `https://wa.me/?text=${encodeURIComponent('https://waaiio.shop/ada-styles')}`, '_blank', 'noopener,noreferrer',
    );
  });

  it('keeps the old /s/ address when the shop domain is not configured', () => {
    vi.stubEnv('NEXT_PUBLIC_SHOP_URL', '');
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
    render(<ShopLinkCard business={base} hasOrdering />);
    expect(screen.getByRole('link', { name: 'https://www.waaiio.com/s/ada-styles' })).toBeTruthy();
  });

  it.each([
    ['the storefront switch is off', { metadata: { web_shop_enabled: false } }, true],
    ['ordering is off', {}, false],
    ['the business is not active', { status: 'pending' }, true],
    ['messaging is suspended', { messaging_suspended: true }, true],
    ['there is no bot code', { bot_code: null }, true],
    ['there is no slug', { slug: null }, true],
  ])('shows nothing when %s', (_label, patch, hasOrdering) => {
    render(<ShopLinkCard business={{ ...base, ...patch }} hasOrdering={hasOrdering} />);
    expect(screen.queryByTestId('shop-link-card')).toBeNull();
  });

  it('shows the link when the storefront switch is on', () => {
    render(<ShopLinkCard business={{ ...base, metadata: { web_shop_enabled: true } }} hasOrdering />);
    expect(screen.getByTestId('shop-link-card')).toBeTruthy();
  });
});
