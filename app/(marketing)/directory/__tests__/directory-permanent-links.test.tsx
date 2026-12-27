// @vitest-environment jsdom
/**
 * Directory merchant link surface test.
 *
 * Verifies: short merchant links with UUID fallback, environment origin,
 * readiness gating and no raw phone display in the WhatsApp CTA.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CAPABILITY_IDS } from '@/lib/capabilities/types';

const BIZ_ID = '550e8400-e29b-41d4-a716-446655440000';
const mockBusinesses = [
  {
    id: BIZ_ID,
    name: 'Test Biz',
    category: 'shop',
    country_code: 'NG',
    city: 'Lagos',
    address: '1 Test St',
    bot_code: 'TESTBIZ',
    wa_method: 'shared' as string | null,
    wa_phone: '+2348001234567' as string | null,
    slug: 'test-biz',
    services: [],
    capabilities: ['ordering', 'chat'],
    events: [],
  },
];

// The API exposes a phone only for the persisted ready channel assignment.
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
  mockBusinesses[0].wa_method = 'shared';
  mockBusinesses[0].wa_phone = '+2348001234567';
  mockBusinesses[0].bot_code = 'TESTBIZ';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({
      businesses: mockBusinesses,
      categories: [{ key: 'shop', label: 'Shop', icon: '🛒' }],
      countries: [{ code: 'NG', name: 'Nigeria', flag: '🇳🇬' }],
    }),
  }));
});

vi.mock('next/link', () => ({
  default: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) => (
    <a href={href} className={className}>{children}</a>
  ),
}));

import DirectoryClient from '../DirectoryClient';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe('Directory merchant link surface', () => {
  it('does not display hardcoded US phone number (12029226251)', async () => {
    render(<DirectoryClient />);
    await waitFor(() => expect(screen.getByText('Test Biz')).toBeTruthy());
    const html = document.body.innerHTML;
    expect(html).not.toContain('12029226251');
    expect(html).not.toContain('1-202-922-6251');
  });

  it.each([
    ['shared', 'https://www.waaiio.com'],
    ['dedicated', 'https://www.waaiio.com'],
    ['shared', 'https://staging.waaiio.com'],
    ['dedicated', 'https://staging.waaiio.com'],
  ])('links a ready %s business to its short URL on %s', async (method, origin) => {
    mockBusinesses[0].wa_method = method;
    vi.stubEnv('NEXT_PUBLIC_APP_URL', origin);
    render(<DirectoryClient />);
    await waitFor(() => expect(screen.getByText('Test Biz')).toBeTruthy());
    const waBtn = screen.getByText('WhatsApp').closest('a');
    expect(waBtn).toBeTruthy();
    expect(waBtn!.getAttribute('href')).toBe(`${origin}/m/TESTBIZ`);
    // No wa.me direct link
    expect(waBtn!.getAttribute('href')).not.toContain('wa.me');
  });

  it.each(['testbiz', 'TEST BIZ'])('retains the UUID fallback for a noncanonical code: %s', async (code) => {
    mockBusinesses[0].bot_code = code;
    render(<DirectoryClient />);
    await screen.findByText('Test Biz');
    expect(screen.getByRole('link', { name: 'WhatsApp' }).getAttribute('href'))
      .toBe(`https://www.waaiio.com/m/${BIZ_ID}`);
  });

  it('retains the UUID fallback for a ready dedicated business without a code', async () => {
    mockBusinesses[0].wa_method = 'dedicated';
    mockBusinesses[0].bot_code = '';
    render(<DirectoryClient />);
    await screen.findByText('Test Biz');
    expect(screen.getByRole('link', { name: 'WhatsApp' }).getAttribute('href'))
      .toBe(`https://www.waaiio.com/m/${BIZ_ID}`);
  });

  it('CTA says "Opens a WhatsApp conversation" not raw phone instructions', async () => {
    render(<DirectoryClient />);
    await waitFor(() => expect(screen.getByText('Test Biz')).toBeTruthy());
    expect(screen.getByText(/Opens a WhatsApp conversation/i)).toBeTruthy();
    expect(document.body.textContent).not.toContain('+2348001234567');
    // No "Text ... to +1-202..." instruction
    expect(screen.queryByText(/Text.*to.*\+1/)).toBeNull();
  });

  it('hides the WhatsApp CTA when the assigned shared channel is unavailable', async () => {
    // The directory API returns both fields null for an inactive/unready assignment.
    mockBusinesses[0].wa_method = null;
    mockBusinesses[0].wa_phone = null;
    render(<DirectoryClient />);
    await screen.findByText('Test Biz');
    expect(screen.getByText('WhatsApp connection unavailable')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'WhatsApp' })).toBeNull();
    expect(screen.queryByText(/Opens a WhatsApp conversation/i)).toBeNull();
  });

  it('hides the shared CTA without a business routing code even when its channel is ready', async () => {
    mockBusinesses[0].bot_code = '';
    render(<DirectoryClient />);
    await screen.findByText('Test Biz');
    expect(screen.getByText('WhatsApp connection unavailable')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'WhatsApp' })).toBeNull();
  });

});

describe('Directory card wording', () => {
  const showBusinesses = (businesses: object[]) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ businesses, categories: [], countries: [] }),
    }));
    render(<DirectoryClient />);
  };
  const service = (n: number) => ({ id: `service-${n}`, name: `Service ${n}`, price: 1000, duration_minutes: 30 });

  it('names the appointment tag, and keeps the names the page already had', async () => {
    showBusinesses([{ ...mockBusinesses[0], capabilities: ['appointment', 'scheduling', 'ordering', 'chat'] }]);
    await screen.findByText('Test Biz');
    for (const name of ['Appointments', 'Bookings', 'Online Orders', 'Live Chat']) {
      expect(screen.getByText(name, { selector: 'span' })).toBeTruthy();
    }
  });

  it('never shows the code name of a feature as its tag', async () => {
    showBusinesses(CAPABILITY_IDS.map((id, i) => ({ ...mockBusinesses[0], id: `biz-${i}`, name: `Biz ${i}`, capabilities: [id] })));
    await screen.findByText('Biz 0');
    const tags = [...document.querySelectorAll('span.bg-brand-50')].map((tag) => tag.textContent);
    expect(tags).toHaveLength(CAPABILITY_IDS.length);
    expect(tags.filter((tag) => (CAPABILITY_IDS as string[]).includes(tag ?? ''))).toEqual([]);
  });

  it.each([[1, 'View 1 service', 'Hide 1 service'], [2, 'View 2 services', 'Hide 2 services']])(
    'counts %i in the services button', async (count, closed, open) => {
      showBusinesses([{ ...mockBusinesses[0], services: Array.from({ length: count }, (_, i) => service(i + 1)) }]);
      const button = await screen.findByRole('button', { name: closed });
      fireEvent.click(button);
      expect(screen.getByRole('button', { name: open })).toBe(button);
      expect(screen.getByText('Service 1')).toBeTruthy();
    },
  );
});
