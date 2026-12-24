// @vitest-environment jsdom
/**
 * M614 CSV upload (Owner 2026-12-10; requirements r3 Q6, F7, W10-W14; r3 build notes 1-2).
 *
 *   reader   size / weight_kg columns; W11, W12; in a file with either column, a row with a different number of
 *            fields from the header, or with a double quote, is refused (W14) and never read shifted (reviews A
 *            P2-1, B P3-1); a "Weight (kg)" heading reads as weight_kg; files without the new columns read exactly
 *            as before
 *   preview  the two columns (W13); refused rows listed with their reason and not imported; W10 help
 *   route    each row checked before insert (one bad value never fails a batch); the new fields only when given
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import BulkUpload from '@/app/dashboard/products/components/BulkUpload';
import { importableRows, mapCSVRow, parseCSV, type CSVProductRow } from '@/app/dashboard/products/components/types';

const inserted: Record<string, unknown>[][] = [];
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const chain = (table: string): Record<string, unknown> => {
      const c: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'order', 'limit']) c[m] = () => c;
      c.maybeSingle = async () => ({ data: table === 'businesses' ? { id: 'b1' } : null, error: null });
      c.insert = async (rows: Record<string, unknown>[]) => { inserted.push(rows); return { error: null }; };
      return c;
    };
    return { auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) }, from: chain };
  },
}));
vi.mock('@/lib/logger', () => ({ logger: { withContext: () => ({ error: () => {} }) } }));

const W11 = 'Size must be small, medium or large';
const W12 = 'Weight must be a number of kg between 0.1 and 1000, with a point for decimals';
const W14 = 'This row has a different number of columns from the header. Check for commas inside a value.';
const read = (csv: string) => parseCSV(csv).map(mapCSVRow);

afterEach(cleanup);
beforeEach(() => { inserted.length = 0; });

describe('CSV reader (parseCSV + mapCSVRow)', () => {
  it('reads size and weight_kg; size is case-insensitive; weight is kg for one item', () => {
    expect(read('name,price,size,weight_kg\nRice tray,1000,Medium,1.5\nDrink,300,,')).toEqual([
      { name: 'Rice tray', price: 1000, description: undefined, category: undefined, stock_quantity: undefined, package_size: 'medium', weight_grams: 1500 },
      { name: 'Drink', price: 300, description: undefined, category: undefined, stock_quantity: undefined },
    ]);
  });
  it('a bad size or weight refuses that row with W11 or W12', () => {
    const rows = read('name,price,size,weight_kg\nA,1,huge,1\nB,1,small,0.04\nC,1,small,abc\nD,1,large,2');
    expect(rows.map(r => r.error ?? null)).toEqual([W11, W12, W12, null]);
    expect(rows[3]).toMatchObject({ package_size: 'large', weight_grams: 2000 });
  });
  it('a comma inside a value (quoted or not) gives MORE fields: refused with W14, never saved shifted', () => {
    const rows = read('name,price,size,weight_kg\nA,1,small,4,5\nB,1,small,"1,250"\n"Rice, big",1,small,4');
    expect(rows.map(r => r.error)).toEqual([W14, W14, W14]);
    expect(rows.every(r => r.weight_grams === undefined && r.package_size === undefined)).toBe(true);
    expect(importableRows(rows)).toEqual([]);
  });
  it('a comma inside a value with trailing columns left off keeps the count equal or lower: refused with W14', () => {
    const rows = [
      ...read('name,price,description,size,weight_kg\nBox,500,"Pack of 2, large"'),
      ...read('name,price,description,weight_kg\nRice,500,"Pack, 5"'),
    ];
    expect(rows.map(r => r.error)).toEqual([W14, W14]);
    expect(rows.every(r => r.weight_grams === undefined && r.package_size === undefined)).toBe(true);
    expect(importableRows(rows)).toEqual([]);
  });
  it('in a file with the new columns, FEWER fields or any double quote is refused with W14', () => {
    const rows = read('name,price,size,weight_kg\nRice,500\n"Rice tray",1000,medium,1.5\nDrink,300,,');
    expect(rows.map(r => r.error ?? null)).toEqual([W14, W14, null]);
  });
  it('a "Weight (kg)" heading, as in the preview, is read as weight_kg', () => {
    expect(read('name,price,Size,Weight (kg)\nRice,500,small,4.5')[0]).toMatchObject({ package_size: 'small', weight_grams: 4500 });
  });
  it('a file without the new columns reads exactly as before, extra fields included', () => {
    expect(read('name,price,category\nJollof Rice, 2500, Food\n"Rice, big",100,Food')).toEqual([
      { name: 'Jollof Rice', price: 2500, description: undefined, category: 'Food', stock_quantity: undefined },
      { name: 'Rice', price: 0, description: undefined, category: '100', stock_quantity: undefined },
    ]);
  });
  it('only rows without an error are sent, without the error field', () => {
    const rows: CSVProductRow[] = [{ name: 'A', price: 1, package_size: 'small' }, { name: 'B', price: 1, error: W11 }];
    expect(importableRows(rows)).toEqual([{ name: 'A', price: 1, package_size: 'small' }]);
  });
});

describe('preview (rendered)', () => {
  const props = { setView: () => {}, curr: '₦', bulkText: '', setBulkText: () => {}, setBulkPreview: () => {}, bulkImporting: false,
    bulkResult: null, setBulkResult: () => {}, handleFileSelect: () => {}, handleBulkTextChange: () => {}, handleBulkImport: () => {},
    fileInputRef: { current: null } };
  it('shows Size and Weight (kg), lists a refused row with its reason, and counts only importable rows', () => {
    const rows = read('name,price,size,weight_kg\nRice tray,1000,medium,1.5\nBad,1,huge,1');
    render(<BulkUpload {...props} bulkPreview={rows} />);
    expect(screen.getByRole('columnheader', { name: 'Size' })).toBeTruthy();
    expect(screen.getByRole('columnheader', { name: 'Weight (kg)' })).toBeTruthy();
    expect(screen.getByText('Medium')).toBeTruthy();
    expect(screen.getByText('1.5')).toBeTruthy();
    expect(screen.getByText(W11)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Import 1 Products' })).toBeTruthy();
    expect(screen.getByText(/Optional columns: size \(small, medium or large\) and weight_kg \(a number in kg for one item, with a point for decimals and no commas, like 4\.5\)\./)).toBeTruthy();
  });
  it('an old file shows the old preview columns only', () => {
    render(<BulkUpload {...props} bulkPreview={read('name,price\nRice,500')} />);
    expect(screen.queryByRole('columnheader', { name: 'Size' })).toBeNull();
    expect(screen.queryByRole('columnheader', { name: 'Weight (kg)' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Import 1 Products' })).toBeTruthy();
  });
});

describe('/api/products/bulk', () => {
  const post = async (products: unknown[]) => {
    const { POST } = await import('@/app/api/products/bulk/route');
    const res = await POST(new NextRequest('http://localhost/api/products/bulk', { method: 'POST', body: JSON.stringify({ business_id: 'b1', products }) }));
    return { status: res.status, body: await res.json() };
  };
  it('a bad size or weight refuses only that row; good rows in the same batch are inserted', async () => {
    const { body } = await post([
      { name: 'A', price: 1, package_size: 'medium', weight_grams: 1500 },
      { name: 'B', price: 1, package_size: 'xl' },
      { name: 'C', price: 1, weight_grams: 99 },
      { name: 'D', price: 1, weight_grams: 1.5 },
      { name: 'E', price: 1 },
    ]);
    expect(body).toMatchObject({ imported: 2, skipped: 3, errors: [{ row: 2, reason: W11 }, { row: 3, reason: W12 }, { row: 4, reason: W12 }] });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].map(r => r.name)).toEqual(['A', 'E']);
    expect(inserted[0][0]).toMatchObject({ package_size: 'medium', weight_grams: 1500 });
  });
  it('a row without the new fields inserts exactly the old columns', async () => {
    await post([{ name: 'E', price: 1 }]);
    expect(Object.keys(inserted[0][0]).sort()).toEqual(
      ['business_id', 'category', 'description', 'is_active', 'name', 'price', 'slug', 'sort_order', 'stock_quantity']);
  });
});
