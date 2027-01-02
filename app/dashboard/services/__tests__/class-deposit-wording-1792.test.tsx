// @vitest-environment jsdom
/**
 * #1792 F4a: on the Services page, class rows say their deposit is per spot (label, tooltip and list line), in the
 * business's currency. Non-class rows are unchanged.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ rows: [] as Record<string, unknown>[], country: 'NG' }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'own', name: 'Demo', country_code: m.country, category: 'fitness', flow_type: 'scheduling', subscription_tier: 'free' }) }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { defaultHasPrice: true, serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'Service name', personLabelPlural: 'Customers' } }) }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/dashboard/ServiceIntakeSettings', () => ({ ServiceIntakeSettings: () => null }));
vi.mock('@/components/dashboard/ItemTaxFields', () => ({ ItemTaxFields: () => null }));
vi.mock('@/components/dashboard/Tooltip', () => ({ Tooltip: ({ text }: { text: string }) => <span data-testid="tip">{text}</span> }));
vi.mock('@/lib/observability/product-events', () => ({ captureProductEvent: vi.fn() }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      for (const name of ['select', 'eq', 'neq', 'is', 'order', 'or', 'gte', 'in', 'limit']) q[name] = () => q;
      const data = table === 'services' ? m.rows.map(r => ({ ...r })) : [];
      q.single = async () => ({ data: null, error: null });
      q.maybeSingle = async () => ({ data: null, error: null });
      q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data, error: null }).then(resolve);
      return q;
    },
  }),
}));

import ServicesPage from '../page';
import { FIELD_TOOLTIPS } from '@/lib/tooltips';

function service(id: string, name: string, overrides = {}) {
  return {
    id, name, category: null, business_id: 'own', service_type: 'booking', deleted_at: null,
    status: 'active', is_active: true, is_class: false, price: 1000, deposit_amount: 500,
    metadata: {}, class_schedule: [], available_days: [], gallery_urls: [], staff_ids: [],
    billing_type: 'one_time', ...overrides,
  };
}

beforeEach(() => {
  m.country = 'NG';
  m.rows = [service('s-1', 'Haircut'), service('c-1', 'Morning Yoga', { is_class: true })];
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

async function openEdit(name: string) {
  fireEvent.click(await screen.findByRole('heading', { name }));
  await screen.findByRole('heading', { name: 'Edit Service' });
}

describe('#1792 F4a Services page deposit wording', () => {
  it('list: class rows say "per spot", service rows do not (Nigeria)', async () => {
    render(<ServicesPage />);
    await screen.findByRole('heading', { name: 'Morning Yoga' });
    const lines = screen.getAllByText(/^Deposit: /).map(e => e.textContent);
    expect(lines.some(t => /^Deposit: ₦500(\.00)? per spot$/.test(t || ''))).toBe(true);
    expect(lines.some(t => /^Deposit: ₦500(\.00)?$/.test(t || ''))).toBe(true);
  });

  it('list: the US business currency', async () => {
    m.country = 'US';
    render(<ServicesPage />);
    await screen.findByRole('heading', { name: 'Morning Yoga' });
    const lines = screen.getAllByText(/^Deposit: /).map(e => e.textContent);
    expect(lines.some(t => /^Deposit: \$500(\.00)? per spot$/.test(t || ''))).toBe(true);
    expect(lines.some(t => /^Deposit: \$500(\.00)?$/.test(t || ''))).toBe(true);
  });

  it('edit form: a class row shows "Deposit per spot (₦)" with the class.deposit tooltip', async () => {
    render(<ServicesPage />);
    await openEdit('Morning Yoga');
    expect(screen.getByText(/Deposit per spot \(₦\)/)).toBeTruthy();
    const tips = screen.getAllByTestId('tip').map(t => t.textContent);
    expect(tips).toContain(FIELD_TOOLTIPS['class.deposit']);
    expect(tips).not.toContain(FIELD_TOOLTIPS['service.deposit']);
  });

  it('edit form: a service row keeps "Deposit ($)" and the service.deposit tooltip (US)', async () => {
    m.country = 'US';
    render(<ServicesPage />);
    await openEdit('Haircut');
    expect(screen.queryByText(/Deposit per spot/)).toBeNull();
    expect(screen.getByText(/^Deposit \(\$\)/)).toBeTruthy();
    const tips = screen.getAllByTestId('tip').map(t => t.textContent);
    expect(tips).toContain(FIELD_TOOLTIPS['service.deposit']);
    expect(tips).not.toContain(FIELD_TOOLTIPS['class.deposit']);
  });

  it('edit form: a class row in the US shows "Deposit per spot ($)"; a Nigerian service row keeps "Deposit (₦)"', async () => {
    m.country = 'US';
    const first = render(<ServicesPage />);
    await openEdit('Morning Yoga');
    expect(screen.getByText(/Deposit per spot \(\$\)/)).toBeTruthy();
    first.unmount();
    m.country = 'NG';
    render(<ServicesPage />);
    await openEdit('Haircut');
    expect(screen.getByText(/^Deposit \(₦\)/)).toBeTruthy();
  });
});
