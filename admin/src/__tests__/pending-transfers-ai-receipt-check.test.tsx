/**
 * Bank Transfers admin page: the receipt reader's result is shown as an
 * "AI receipt check" hint, not as proof of payment (Owner wording 2026-12-15,
 * SEC-006). `verified_by_ocr` storage is unchanged; only labels changed.
 */
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

const mocks = vi.hoisted(() => ({ rows: [] as unknown[], write: vi.fn(), csv: vi.fn() }));
vi.mock('@/lib/supabase', () => ({ adminDb: { from: (table: string) => {
  const query = {
    select: () => query, order: () => query, in: () => query,
    update: mocks.write, insert: mocks.write,
    then: (resolve: (value: unknown) => unknown) => Promise.resolve({
      data: table === 'pending_transfers' ? mocks.rows : [{ id: 'business1', name: 'QA Business' }], error: null,
    }).then(resolve),
  };
  return query;
} } }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ role: 'admin', userId: 'admin1' }) }));
vi.mock('@/lib/auditLog', () => ({ logAudit: vi.fn() }));
vi.mock('@/lib/csv', () => ({ downloadCSV: mocks.csv }));
import PendingTransfers from '../pages/PendingTransfers';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const row = (ref: string, match: boolean) => ({ id: ref, business_id: 'business1', reference_code: ref,
  expected_amount: 500000, currency: 'NGN', status: 'pending', customer_name: 'QA Customer',
  created_at: '2026-12-01T00:00:00Z', verified_by_ocr: match });

it('labels the AI result as a receipt check in the card, column, cells, detail and CSV', async () => {
  mocks.rows = [row('QA-MATCH', true), row('QA-NOMATCH', false)];
  render(<PendingTransfers />);
  await screen.findByText('QA-MATCH');

  expect(screen.getByText('AI receipt check: Match')).toBeInTheDocument();
  expect(screen.getByText('AI receipt check')).toBeInTheDocument();
  expect(screen.queryByText(/OCR/)).toBeNull();
  expect(within(screen.getByText('QA-MATCH').closest('tr')!).getByText('Match')).toBeInTheDocument();
  const noMatchRow = within(screen.getByText('QA-NOMATCH').closest('tr')!);
  expect(noMatchRow.queryByText('Match')).toBeNull();
  expect(noMatchRow.getByText('No match')).toBeInTheDocument();

  fireEvent.click(screen.getByText('QA-MATCH'));
  const detail = screen.getByText('Transfer Details').closest('div')!.parentElement!;
  expect(within(detail).getAllByText('AI receipt check').length).toBeGreaterThan(0);
  expect(screen.queryByText(/OCR Verified/)).toBeNull();

  fireEvent.click(screen.getByText('Export CSV'));
  const rows = mocks.csv.mock.calls[0][0] as Record<string, unknown>[];
  expect(rows.map(r => r.ai_receipt_check).sort()).toEqual(['Match', 'No match']);
  expect(rows[0]).not.toHaveProperty('ocr_verified');
  expect(mocks.write).not.toHaveBeenCalled();
});

it('detail row says "No match" when the AI did not match', async () => {
  mocks.rows = [row('QA-NOMATCH', false)];
  render(<PendingTransfers />);
  fireEvent.click(await screen.findByText('QA-NOMATCH'));
  // One in the table cell, one in the detail pop-up row.
  expect(screen.getAllByText('No match')).toHaveLength(2);
  const label = screen.getAllByText('AI receipt check').find(el => el.closest('table') === null)!;
  expect(label.parentElement!.textContent).toContain('No match');
});
