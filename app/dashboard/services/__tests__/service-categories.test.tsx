// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({
  rows: [] as Record<string, unknown>[],
  from: vi.fn(),
  writes: [] as Record<string, unknown>[],
}));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'own', name: 'Demo', country_code: 'NG', category: 'salon', flow_type: 'scheduling', subscription_tier: 'free' }) }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { defaultHasPrice: true, serviceName: 'Service', serviceNamePlural: 'Services', namePlaceholder: 'Service name', personLabelPlural: 'Customers' } }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ from: m.from }) }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/dashboard/ServiceIntakeSettings', () => ({ ServiceIntakeSettings: () => null }));
vi.mock('@/components/dashboard/ItemTaxFields', () => ({ ItemTaxFields: () => null }));
vi.mock('@/lib/observability/product-events', () => ({ captureProductEvent: vi.fn() }));

import ServicesPage from '../page';

function service(id: string, name: string, category: string | null, overrides = {}) {
  return {
    id, name, category, business_id: 'own', service_type: 'booking', deleted_at: null,
    status: 'active', is_active: true, is_class: false, price: 100, deposit_amount: 0,
    metadata: {}, class_schedule: [], available_days: [], gallery_urls: [], staff_ids: [],
    billing_type: 'one_time', ...overrides,
  };
}

beforeEach(() => {
  m.rows = [];
  m.writes = [];
  m.from.mockImplementation((table: string) => {
    const filters: ((row: Record<string, unknown>) => boolean)[] = [];
    const q: Record<string, unknown> = {};
    let patch: Record<string, unknown> | undefined;
    let inserted: Record<string, unknown> | undefined;
    q.select = () => q;
    q.eq = (key: string, value: unknown) => { filters.push(row => row[key] === value); return q; };
    q.neq = (key: string, value: unknown) => { filters.push(row => row[key] !== value); return q; };
    q.is = q.eq;
    for (const name of ['order', 'or', 'gte', 'in', 'limit']) q[name] = () => q;
    q.update = (value: Record<string, unknown>) => { patch = value; return q; };
    q.insert = (value: Record<string, unknown>) => { inserted = value; return q; };
    const finish = async (single = false) => {
      if (table !== 'services') return { data: [], error: null };
      if (inserted) {
        m.writes.push({ ...inserted });
        const row = service(`new-${m.rows.length}`, String(inserted.name), null, inserted);
        m.rows.push(row);
        return { data: row, error: null };
      }
      const selected = m.rows.filter(row => filters.every(filter => filter(row)));
      if (patch) {
        m.writes.push({ ...patch });
        selected.forEach(row => Object.assign(row, patch));
      }
      return { data: single ? selected[0] || null : selected.map(row => ({ ...row })), error: null };
    };
    q.single = () => finish(true);
    q.maybeSingle = () => finish(true);
    q.then = (resolve: (result: unknown) => unknown) => finish().then(resolve);
    return q;
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

const category = () => screen.getByLabelText('Category') as HTMLInputElement | HTMLSelectElement;
const optionNames = () => Array.from((category() as HTMLSelectElement).options).map(o => o.textContent);
const changeCategory = (value: string) => fireEvent.change(category(), { target: { value } });
const addCategory = () => fireEvent.change(category(), { target: { value: (screen.getByRole('option', { name: '+ Add new category' }) as HTMLOptionElement).value } });
async function openAdd(name: string) {
  fireEvent.click(await screen.findByRole('button', { name: '+ Add Service' }));
  fireEvent.change(screen.getByPlaceholderText('Service name'), { target: { value: name } });
}
async function saveAdd(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Add Service' }));
  await screen.findByRole('heading', { name });
}
async function edit(name: string) {
  fireEvent.click(await screen.findByRole('heading', { name }));
  expect(await screen.findByRole('heading', { name: 'Edit Service' })).toBeTruthy();
}
async function saveEdit(name: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  await screen.findByRole('heading', { name });
}

describe('Services dashboard categories', () => {
  it('starts with optional text, saves no category and assigns the first category on edit', async () => {
    render(<ServicesPage />);
    await openAdd('Haircut');
    expect(category().tagName).toBe('INPUT');
    expect(category().id).toBe('service-category');
    expect(category().getAttribute('placeholder')).toContain('Hair, Lashes, Facials');
    expect(category().getAttribute('aria-describedby')).toContain('service-category-hint');
    expect((category() as HTMLInputElement).maxLength).toBe(100);
    await saveAdd('Haircut');
    expect(m.writes[0]).toMatchObject({ name: 'Haircut', category: null });
    await edit('Haircut');
    changeCategory('  Hair styling  ');
    fireEvent.blur(category());
    await saveEdit('Haircut');
    expect(m.writes[1]).toMatchObject({ category: 'Hair styling' });
    expect(screen.getByText('Hair styling')).toBeTruthy();
    await edit('Haircut');
    expect(category().value).toBe('Hair styling');
  });

  it('lists only this business\'s non-giving non-deleted service categories including inactive rows', async () => {
    m.rows = [
      service('a', 'Trim', 'Hair'), service('b', 'Lash fill', 'Lashes', { status: 'inactive', is_active: false }),
      service('c', 'Contribution', 'Giving category', { service_type: 'giving' }),
      service('d', 'Deleted', 'Deleted category', { deleted_at: '2026-12-19' }),
      service('e', 'Other business service', 'Foreign category', { business_id: 'other' }),
    ];
    render(<ServicesPage />);
    await openAdd('Facial');
    expect(optionNames()).toEqual(['No category', 'Hair', 'Lashes', '+ Add new category']);
    changeCategory('Lashes');
    await saveAdd('Facial');
    expect(m.writes[0]).toMatchObject({ business_id: 'own', category: 'Lashes' });
    expect(m.from.mock.calls.every(([table]) => table !== 'products')).toBe(true);
    await edit('Facial');
    addCategory();
    changeCategory('Wrong choice');
    fireEvent.click(screen.getByRole('button', { name: 'Choose an existing category instead' }));
    expect(category().value).toBe('Lashes');
    addCategory();
    changeCategory('  hair  ');
    fireEvent.blur(category());
    expect(category().value).toBe('Hair');
    await saveEdit('Facial');
    expect(m.writes[1]).toMatchObject({ category: 'Hair' });
  });

  it('moves and clears the final assigned service and refreshes the category options', async () => {
    m.rows = [service('a', 'Haircut', 'Hair'), service('b', 'Lash fill', 'Lashes')];
    render(<ServicesPage />);
    await edit('Haircut');
    changeCategory('Lashes');
    await saveEdit('Haircut');
    expect(screen.queryByText('Hair')).toBeNull();
    await edit('Haircut');
    expect(optionNames()).toEqual(['No category', 'Lashes', '+ Add new category']);
    changeCategory('');
    await saveEdit('Haircut');
    expect(m.writes.at(-1)).toMatchObject({ category: null });
    await edit('Lash fill');
    changeCategory('');
    await saveEdit('Lash fill');
    await openAdd('Facial');
    expect(category().tagName).toBe('INPUT');
    expect(category().value).toBe('');
  });

  it('adds a new category, keeps it for an inactive service and removes it after deletion', async () => {
    m.rows = [service('a', 'Haircut', 'Hair'), service('b', 'Lash fill', null)];
    render(<ServicesPage />);
    await edit('Lash fill');
    addCategory();
    changeCategory('  Eye care  ');
    fireEvent.blur(category());
    await saveEdit('Lash fill');
    fireEvent.click(screen.getByRole('button', { name: 'Active: Lash fill' }));
    await screen.findByRole('button', { name: 'Inactive: Lash fill' });
    await openAdd('Facial');
    expect(optionNames()).toContain('Eye care');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inactive: Lash fill' }));
    await screen.findByRole('button', { name: 'Active: Lash fill' });
    await edit('Lash fill');
    expect(category().value).toBe('Eye care');
    vi.stubGlobal('confirm', () => true);
    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Lash fill' })).toBeNull());
    await openAdd('Facial');
    expect(optionNames()).toEqual(['No category', 'Hair', '+ Add new category']);
  });

  it('validates overlength without dropping the entered form and saves after correction', async () => {
    render(<ServicesPage />);
    await openAdd('Haircut');
    changeCategory('x'.repeat(101));
    expect(category().getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toContain('100 characters or fewer');
    fireEvent.click(screen.getByRole('button', { name: 'Add Service' }));
    expect(m.writes).toEqual([]);
    expect((screen.getByPlaceholderText('Service name') as HTMLInputElement).value).toBe('Haircut');
    expect(category().value).toBe('x'.repeat(101));
    changeCategory('x'.repeat(100));
    expect(screen.queryByRole('alert')).toBeNull();
    await saveAdd('Haircut');
    expect(m.writes[0].category).toBe('x'.repeat(100));
  });

  it('normalizes against existing category names on save even if a blur did not occur', async () => {
    m.rows = [service('a', 'Haircut', 'Hair Styling')];
    render(<ServicesPage />);
    await openAdd('Blowout');
    addCategory();
    changeCategory(' hair   styling ');
    await saveAdd('Blowout');
    expect(m.writes[0].category).toBe('Hair Styling');
  });
});
