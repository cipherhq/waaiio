// @vitest-environment jsdom
/**
 * M614 product form (Owner 2026-12-10; requirements r3 F1-F5, F3a, Q8, Q9, W1-W7b): Package size and Weight per item.
 * Rendered: the exact labels, options and help text; typing and choosing; inline errors. Save: what the form writes,
 * and that editing anything else keeps a saved size and weight.
 */
import React, { useState } from 'react';
import { readFileSync } from 'node:fs';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PackageFields from '@/app/dashboard/products/components/PackageFields';
import { EMPTY_PRODUCT } from '@/app/dashboard/products/components/types';
import { packageFieldsForSave, type PackageSize } from '@/lib/products/package';
import ProductsPage from '@/app/dashboard/products/page';

// F3a rendered page: the products read returns one saved product; every update payload is recorded.
const db = vi.hoisted(() => ({ updates: [] as Array<{ table: string; payload: Record<string, unknown> }> }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-614', country_code: 'NG', category: 'retail' }), useCapabilities: () => ({ capabilities: [] }) }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { personLabelPlural: 'Customers' } }) }));
vi.mock('@/lib/observability/product-events', () => ({ captureProductEvent: vi.fn() }));
vi.mock('next/image', () => ({ default: (props: React.ImgHTMLAttributes<HTMLImageElement>) => <img {...props} /> }));
vi.mock('@/app/dashboard/products/components/ProductList', () => ({
  default: ({ products, openEdit }: { products: Array<{ id: string; name: string }>; openEdit: (p: unknown) => void }) =>
    <>{products.map(p => <button key={p.id} onClick={() => openEdit(p)}>Edit {p.name}</button>)}</>,
}));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({
  from: (table: string) => {
    const rows = table === 'products'
      ? [{ id: 'p1', name: 'Rice tray', description: null, price: 3000, image_url: null, gallery_urls: [], category: null, stock_quantity: null,
        is_active: true, sort_order: 0, has_variants: false, package_size: 'medium', weight_grams: 1500 }]
      : [];
    const result = { data: rows, error: null, count: rows.length };
    const chain: Record<string, unknown> = {
      then: (resolve: (v: typeof result) => unknown) => Promise.resolve(result).then(resolve),
      update: (payload: Record<string, unknown>) => { db.updates.push({ table, payload }); return chain; },
      single: async () => ({ data: null, error: null }), maybeSingle: async () => ({ data: null, error: null }),
    };
    for (const m of ['select', 'eq', 'in', 'is', 'order', 'limit', 'not', 'gte', 'lte', 'delete', 'insert', 'upsert']) chain[m] = () => chain;
    return chain;
  },
  storage: { from: () => ({ upload: async () => ({ error: null }), getPublicUrl: () => ({ data: { publicUrl: '' } }) }) },
  functions: { invoke: async () => ({ data: null, error: null }) },
}) }));

type Form = { package_size?: PackageSize | null; weight_grams?: number | null; weight_input?: string };
let latest: Form;

function Harness({ initial }: { initial: Form }) {
  const [f, setF] = useState<Form>(initial);
  latest = f;
  return <PackageFields packageSize={f.package_size} weightGrams={f.weight_grams} weightInput={f.weight_input} onChange={next => setF({ ...f, ...next })} />;
}

afterEach(cleanup);

describe('PackageFields (rendered)', () => {
  it('shows the approved labels, options and help (W1-W3, W5, W6); a new product has neither set', () => {
    render(<Harness initial={{ package_size: EMPTY_PRODUCT.package_size, weight_grams: EMPTY_PRODUCT.weight_grams }} />);
    const size = screen.getByLabelText('Package size (for delivery riders)') as HTMLSelectElement;
    expect(Array.from(size.options).map(o => o.textContent)).toEqual(
      ['Not set', 'Small — fits in a bag', 'Medium — needs a delivery box', 'Large — needs a car or van']);
    expect(size.value).toBe('');
    expect(screen.getByText("Riders see this before they accept a delivery. Leave it as Not set if you don't use riders.")).toBeTruthy();
    const weight = screen.getByLabelText('Weight per item (kg), optional') as HTMLInputElement;
    expect(weight.value).toBe('');
    expect(screen.getByText('Include the packaging. Riders see the total for the order.')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(packageFieldsForSave(latest)).toEqual({ ok: true, fields: { package_size: null, weight_grams: null } });
  });

  it('choosing a size and typing 4,5 saves Medium and 4.5 kg; clearing both saves NULL', () => {
    render(<Harness initial={{ package_size: null, weight_grams: null }} />);
    fireEvent.change(screen.getByLabelText('Package size (for delivery riders)'), { target: { value: 'medium' } });
    fireEvent.change(screen.getByLabelText('Weight per item (kg), optional'), { target: { value: '4,5' } });
    expect(packageFieldsForSave(latest)).toEqual({ ok: true, fields: { package_size: 'medium', weight_grams: 4500 } });
    fireEvent.change(screen.getByLabelText('Package size (for delivery riders)'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Weight per item (kg), optional'), { target: { value: '' } });
    expect(packageFieldsForSave(latest)).toEqual({ ok: true, fields: { package_size: null, weight_grams: null } });
  });

  it('a comma thousands figure shows W7b and blocks the save; out of range shows W7; 0.05 saves 0.1', () => {
    render(<Harness initial={{ package_size: null, weight_grams: null }} />);
    const weight = screen.getByLabelText('Weight per item (kg), optional');
    for (const v of ['1,000', '1,250', '4,50']) {
      fireEvent.change(weight, { target: { value: v } });
      expect(screen.getByRole('alert').textContent).toBe("Use a point for decimals, like 4.5. Don't use commas in the weight.");
      expect(weight.getAttribute('aria-invalid')).toBe('true');
      expect(packageFieldsForSave(latest)).toEqual({ ok: false, error: "Use a point for decimals, like 4.5. Don't use commas in the weight." });
    }
    for (const v of ['0.04', '1001', 'abc']) {
      fireEvent.change(weight, { target: { value: v } });
      expect(screen.getByRole('alert').textContent).toBe('Enter a weight between 0.1 and 1,000 kg, or leave it empty.');
      expect(packageFieldsForSave(latest).ok).toBe(false);
    }
    fireEvent.change(weight, { target: { value: '0.05' } });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(packageFieldsForSave(latest)).toEqual({ ok: true, fields: { package_size: null, weight_grams: 100 } });
  });

  it('a saved product shows its size and weight', () => {
    render(<Harness initial={{ package_size: 'large', weight_grams: 1500 }} />);
    expect((screen.getByLabelText('Package size (for delivery riders)') as HTMLSelectElement).value).toBe('large');
    expect((screen.getByLabelText('Weight per item (kg), optional') as HTMLInputElement).value).toBe('1.5');
  });
});

describe('edit keeps size and weight (F3a)', () => {
  it('a loaded product edited only in its name saves the same size and weight', () => {
    // The page opens a product as { ...row, weight_input: undefined } (page.tsx openEdit) and changes the name only.
    const row = { ...EMPTY_PRODUCT, id: 'p1', name: 'Rice tray', package_size: 'medium' as const, weight_grams: 1500 };
    const form = { ...row, weight_input: undefined, name: 'Rice tray (large)' };
    expect(packageFieldsForSave(form)).toEqual({ ok: true, fields: { package_size: 'medium', weight_grams: 1500 } });
  });
  it('rendered page: load a Medium 1.5 kg product, change only its name, save: the update keeps medium and 1500', async () => {
    db.updates.length = 0;
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
    try {
      render(<ProductsPage />);
      fireEvent.click(await screen.findByRole('button', { name: 'Edit Rice tray' }));
      expect((await screen.findByLabelText('Package size (for delivery riders)') as HTMLSelectElement).value).toBe('medium');
      expect((screen.getByLabelText('Weight per item (kg), optional') as HTMLInputElement).value).toBe('1.5');
      fireEvent.change(screen.getByDisplayValue('Rice tray'), { target: { value: 'Rice tray (family)' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
      await waitFor(() => expect(db.updates.some(u => u.table === 'products')).toBe(true));
      const saved = db.updates.find(u => u.table === 'products')!.payload;
      expect(saved).toMatchObject({ name: 'Rice tray (family)', package_size: 'medium', weight_grams: 1500 });
      expect(saved).not.toHaveProperty('weight_input');
    } finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  });
  it('the page loads both columns, opens a product with an untouched weight box, and saves through packageFieldsForSave', () => {
    const page = readFileSync('app/dashboard/products/page.tsx', 'utf8');
    expect(page).toMatch(/\.select\('[^']*\bpackage_size, weight_grams'\)/);
    expect(page).toContain('setForm({ ...product, gallery_urls: product.gallery_urls || [], weight_input: undefined });');
    expect(page).toContain('const pkg = packageFieldsForSave(form);');
    expect(page).toContain('...pkg.fields,');
    expect(readFileSync('app/dashboard/products/components/ProductForm.tsx', 'utf8')).toContain('<PackageFields');
  });
});
