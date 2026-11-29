// @vitest-environment jsdom
/**
 * WhatsApp title hint on the dashboard pages (Owner 2026-11-29). Renders each
 * real page, opens its add form, types a short, an exactly-24 and a too-long
 * name, and checks the hint (and that Save is not blocked when the name is
 * long). Services and tables preview the hard cut the booking and table lists
 * use; giving, events, ticket types and weekly-menu dishes use truncTitle.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OVER_HARD, expectHintFollows } from '@/components/dashboard/__tests__/title-hint-helpers';

vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => ({ id: 'biz-1', name: 'Mama Put', slug: 'mama-put', country_code: 'NG', category: 'restaurant',
    flow_type: 'scheduling', subscription_tier: 'premium', recurring_enabled: false, capabilities: [], selectedCapabilities: [] }),
  useDashboard: () => ({ isImpersonating: false }),
}));
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('@/components/dashboard/PageHeader', () => ({ PageHeader: ({ title, children }: { title: string; children?: React.ReactNode }) => <div><h1>{title}</h1>{children}</div> }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/dashboard/EmptyState', () => ({ default: () => null }));
vi.mock('@/components/dashboard/ServiceIntakeSettings', () => ({ ServiceIntakeSettings: () => null }));
vi.mock('@/components/dashboard/ItemTaxFields', () => ({ ItemTaxFields: () => null }));
vi.mock('@/components/dashboard/seating/InternalHolds', () => ({ default: () => null }));
vi.mock('@/components/ui/PlacesAutocomplete', () => ({ default: () => null }));
vi.mock('@/components/ui/StyledQRCode', () => ({ StyledQRCode: () => null }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { defaultHasPrice: true, serviceName: 'Service', serviceNamePlural: 'Services', personLabelPlural: 'Customers', namePlaceholder: 'e.g. Haircut' } }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => {
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'is', 'in', 'or', 'gte', 'lte', 'order', 'limit', 'update', 'insert']) chain[m] = () => chain;
    chain.maybeSingle = async () => ({ data: null, error: null });
    chain.single = async () => ({ data: null, error: null });
    chain.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null, count: 0 }).then(r);
    return { from: () => chain, auth: { getUser: async () => ({ data: { user: null } }) } };
  },
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('services page', () => {
  it('service name hint previews the booking list cut', async () => {
    const { default: ServicesPage } = await import('@/app/dashboard/services/page');
    render(<ServicesPage />);
    fireEvent.click(await screen.findByRole('button', { name: '+ Add Service' }));
    expectHintFollows(await screen.findByPlaceholderText('e.g. Haircut'), OVER_HARD);
  });
});

describe('giving page', () => {
  it('category name hint', async () => {
    const { default: GivingPage } = await import('@/app/dashboard/giving/page');
    render(<GivingPage />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Add Category' }))[0]);
    expectHintFollows(screen.getByPlaceholderText('e.g., Tithe, Offering, Building Fund'));
    expect((screen.getByRole('button', { name: 'Add Category' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('seating page', () => {
  it('table name hint previews the table list cut', async () => {
    const { default: SeatingPage } = await import('@/app/dashboard/seating/page');
    render(<SeatingPage />);
    fireEvent.click(await screen.findByRole('button', { name: '+ Add Seating' }));
    expectHintFollows(screen.getByPlaceholderText('e.g. Table 1, VIP Booth A, Patio Section'), OVER_HARD);
    expect((screen.getByRole('button', { name: 'Add Seating' }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('events page', () => {
  it('event name and new ticket type name hints', async () => {
    const { default: EventsPage } = await import('@/app/dashboard/events/page');
    render(<EventsPage />);
    fireEvent.click(await screen.findByRole('button', { name: '+ New Event' }));
    expectHintFollows(screen.getByLabelText('Event name'));
    expectHintFollows(screen.getByPlaceholderText('e.g. VIP'));
  });
});

describe('weekly menu upload', () => {
  it('each dish name has its own hint', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ limit: 5, left: 5, on_free_plan: false, week_start: '2026-11-30', week_end: '2026-12-06' }), { status: 200 })));
    const { default: WeeklyMenuUpload } = await import('@/app/dashboard/products/components/WeeklyMenuUpload');
    render(<WeeklyMenuUpload businessId="biz-1" curr="₦" setView={() => {}} onSaved={() => {}} />);
    await waitFor(() => expect(screen.getByRole('button', { name: '+ Add a dish' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '+ Add a dish' }));
    fireEvent.click(screen.getByRole('button', { name: '+ Add a dish' }));
    const inputs = screen.getAllByLabelText('Dish name');
    expect(inputs).toHaveLength(2);
    expect(inputs[0].getAttribute('aria-describedby')).not.toBe(inputs[1].getAttribute('aria-describedby'));
    expectHintFollows(screen.getAllByLabelText('Dish name')[1]);
  });
});
