// @vitest-environment jsdom
/** Header, phone menu and footer shared by every public page. */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ path: '/', session: null as object | null }));
const signOut = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock('next/navigation', () => ({ usePathname: () => state.path }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { getSession: async () => ({ data: { session: state.session } }), signOut } }),
}));

import Navbar from '@/components/marketing/Navbar';
import Footer from '@/components/marketing/Footer';

async function header(path = '/', session: object | null = null) {
  state.path = path;
  state.session = session;
  await act(async () => { render(<Navbar />); });
  return within(screen.getByRole('banner'));
}
const menuButton = () => screen.getByRole('button', { name: 'Menu' });
const phoneMenu = () => screen.queryByRole('navigation', { name: 'Menu' });

beforeEach(() => { signOut.mockClear(); });
afterEach(cleanup);

describe('header', () => {
  it('shows the agreed links, sign-up and log-in to visitors', async () => {
    const h = await header();
    const links = within(h.getByRole('navigation', { name: 'Main' })).getAllByRole('link');
    expect(links.map((l) => [l.textContent, l.getAttribute('href')])).toEqual([
      ['Features', '/features'], ['Delivery', '/delivery'], ['Directory', '/directory'], ['Pricing', '/pricing'], ['FAQ', '/faq'], ['Help', '/help'],
    ]);
    expect(h.getByRole('link', { name: 'Start free' }).getAttribute('href')).toBe('/get-started');
    expect(h.getByRole('link', { name: 'Log in' }).getAttribute('href')).toBe('/login');
    expect(h.queryByRole('link', { name: 'Dashboard' })).toBeNull();
  });

  it('keeps sign-up visible at every screen size', async () => {
    const h = await header();
    expect(h.getByRole('link', { name: 'Start free' }).className.split(' ')).not.toContain('hidden');
  });

  it('shows Dashboard and Log out instead when signed in', async () => {
    const h = await header('/', { user: {} });
    expect(h.getByRole('link', { name: 'Dashboard' }).getAttribute('href')).toBe('/dashboard');
    expect(h.getByRole('button', { name: 'Log out' })).toBeTruthy();
    expect(h.queryByRole('link', { name: 'Start free' })).toBeNull();
    expect(h.queryByRole('link', { name: 'Log in' })).toBeNull();
  });

  it('marks the page you are on', async () => {
    const h = await header('/pricing');
    expect(h.getByRole('link', { name: 'Pricing' }).getAttribute('aria-current')).toBe('page');
    expect(h.getByRole('link', { name: 'Features' }).getAttribute('aria-current')).toBeNull();
  });
});

describe('phone menu', () => {
  it('opens and closes from the button', async () => {
    await header();
    expect(phoneMenu()).toBeNull();
    expect(menuButton().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(menuButton());
    expect(menuButton().getAttribute('aria-expanded')).toBe('true');
    expect(phoneMenu()?.id).toBe(menuButton().getAttribute('aria-controls'));
    fireEvent.click(menuButton());
    expect(phoneMenu()).toBeNull();
    // Never point a screen reader at a menu that is not on the page.
    expect(menuButton().hasAttribute('aria-controls')).toBe(false);
  });

  it('lists the same links as the header, plus log-in', async () => {
    await header();
    fireEvent.click(menuButton());
    expect(within(phoneMenu()!).getAllByRole('link').map((l) => l.textContent))
      .toEqual(['Features', 'Delivery', 'Directory', 'Pricing', 'FAQ', 'Help', 'Log in']);
  });

  it('closes on Escape and gives focus back to the button', async () => {
    await header();
    fireEvent.click(menuButton());
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(phoneMenu()).toBeNull();
    expect(document.activeElement).toBe(menuButton());
  });

  it('closes when a link is chosen', async () => {
    await header();
    fireEvent.click(menuButton());
    fireEvent.click(within(phoneMenu()!).getByRole('link', { name: 'Help' }));
    expect(phoneMenu()).toBeNull();
  });

  it('signs out from the menu', async () => {
    await header('/', { user: {} });
    fireEvent.click(menuButton());
    await act(async () => { fireEvent.click(within(phoneMenu()!).getByRole('button', { name: 'Log out' })); });
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(phoneMenu()).toBeNull();
  });
});

describe('no dead links', () => {
  it('every header and footer page link has a page', async () => {
    await header();
    render(<Footer />);
    const paths = new Set(screen.getAllByRole('link', { hidden: true })
      .map((l) => l.getAttribute('href')!)
      .filter((href) => href.startsWith('/'))
      .map((href) => href.split('#')[0]));
    expect(paths.size).toBeGreaterThan(20);
    for (const path of paths) {
      const found = ['app/(marketing)', 'app/(auth)', 'app'].some((dir) => existsSync(resolve(process.cwd(), dir, `.${path}`, 'page.tsx')));
      expect(found, `no page for ${path}`).toBe(true);
    }
  });

  it('older links to /#faq still land on the questions', () => {
    expect(readFileSync('app/(marketing)/page.tsx', 'utf-8')).toContain('id="faq"');
  });

  it('keeps Directory and White Label reachable from the footer', () => {
    render(<Footer />);
    expect(screen.getByRole('link', { name: 'Directory' }).getAttribute('href')).toBe('/directory');
    expect(screen.getByRole('link', { name: 'White Label' }).getAttribute('href')).toBe('/white-label');
  });
});
